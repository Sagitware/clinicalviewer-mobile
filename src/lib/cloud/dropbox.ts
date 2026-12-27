import { fetch } from 'expo/fetch';
import * as AuthSession from 'expo-auth-session';
import { isExpoGo } from '../runtime';
import { AuthExpiredError, SignInCancelled, type CloudEntry, type CloudProvider } from './types';

const APP_KEY = process.env.EXPO_PUBLIC_DROPBOX_APP_KEY ?? '';
const BASE_SCOPES = ['files.metadata.read', 'files.content.read'];
const SHARING_SCOPE = 'sharing.read';

/** The Dropbox-API-Arg header must be ASCII: other characters are sent as JSON \u escapes. */
function apiArg(arg: object): string {
  return JSON.stringify(arg).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const discovery = {
  authorizationEndpoint: 'https://www.dropbox.com/oauth2/authorize',
  tokenEndpoint: 'https://api.dropboxapi.com/oauth2/token',
};

interface DropboxEntry {
  '.tag': 'file' | 'folder' | 'deleted';
  id: string;
  name: string;
  path_lower?: string;
  size?: number;
}

/**
 * Dropbox via OAuth 2 PKCE. The short-lived access token is held in memory only,
 * so the user signs in again after the app restarts.
 */
class DropboxProvider implements CloudProvider {
  readonly id = 'dropbox' as const;
  readonly label = 'Dropbox';
  // In Expo Go the OAuth redirect would be exp://<your-ip>/..., which Dropbox can't have registered.
  readonly configured = !isExpoGo && Boolean(APP_KEY);
  private token: string | null = null;
  /** Scopes granted with the current token. */
  private scopes = new Set<string>();

  account() {
    return this.token ? 'Connected' : null;
  }

  async restore() {
    return this.token != null;
  }

  async signIn(extraScopes: string[] = []): Promise<void> {
    const redirectUri = AuthSession.makeRedirectUri({ scheme: 'clinicalview', path: 'oauth/dropbox' });
    const request = new AuthSession.AuthRequest({
      clientId: APP_KEY,
      redirectUri,
      responseType: AuthSession.ResponseType.Code,
      usePKCE: true,
      scopes: [...BASE_SCOPES, ...extraScopes],
      extraParams: { token_access_type: 'online' },
    });
    const result = await request.promptAsync(discovery);
    if (result.type !== 'success') {
      if (result.type === 'error') throw new Error(result.error?.description ?? 'Dropbox sign-in failed.');
      throw new SignInCancelled();
    }
    const tokens = await AuthSession.exchangeCodeAsync(
      {
        clientId: APP_KEY,
        code: result.params.code,
        redirectUri,
        extraParams: { code_verifier: request.codeVerifier ?? '' },
      },
      discovery,
    );
    this.token = tokens.accessToken;
    this.scopes = new Set((tokens.scope ?? [...BASE_SCOPES, ...extraScopes].join(' ')).split(' '));
  }

  /**
   * Signs in with permission to read shared links. That permission (sharing.read) is asked for
   * only here, so browsing your own Dropbox keeps working if the app key doesn't have it.
   */
  async ensureSharingAccess(): Promise<void> {
    if (this.token && this.scopes.has(SHARING_SCOPE)) return;
    await this.signIn([SHARING_SCOPE]);
  }

  /** Lists a folder inside a shared link. `path` is relative to the link's folder ('' for its top). */
  async listShared(url: string, path: string): Promise<CloudEntry[]> {
    const out: CloudEntry[] = [];
    let body = (await this.rpc('files/list_folder', { path, shared_link: { url } })) as {
      entries: DropboxEntry[];
      cursor: string;
      has_more: boolean;
    };
    for (;;) {
      for (const e of body.entries) {
        // The id carries the path inside the link, which is what get_shared_link_file needs.
        const id = `${path}/${e.name}`;
        if (e['.tag'] === 'folder') out.push({ id, name: e.name, kind: 'folder' });
        else if (e['.tag'] === 'file') out.push({ id, name: e.name, kind: 'file', size: e.size });
      }
      if (!body.has_more) break;
      body = (await this.rpc('files/list_folder/continue', { cursor: body.cursor })) as typeof body;
    }
    return out;
  }

  /** Downloads a shared-link file, or a file at `path` inside a shared folder link. */
  async downloadShared(url: string, path?: string, signal?: AbortSignal): Promise<{ name: string; bytes: Uint8Array }> {
    const res = await fetch('https://content.dropboxapi.com/2/sharing/get_shared_link_file', {
      method: 'POST',
      headers: { ...this.auth(), 'Dropbox-API-Arg': apiArg(path ? { url, path } : { url }) },
      signal,
    });
    if (res.status === 409) throw new Error('Dropbox could not open this link. It may have expired, or need a password.');
    this.check(res.status);
    let name = path?.split('/').pop() ?? '';
    try {
      name = (JSON.parse(res.headers.get('dropbox-api-result') ?? '{}') as { name?: string }).name ?? name;
    } catch {
      // Keep the name from the path.
    }
    return { name: name || 'download', bytes: new Uint8Array(await res.arrayBuffer()) };
  }

  async signOut(): Promise<void> {
    if (this.token) {
      await fetch('https://api.dropboxapi.com/2/auth/token/revoke', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}` },
      }).catch(() => null);
    }
    this.token = null;
  }

  async list(folder: CloudEntry | null): Promise<CloudEntry[]> {
    const out: CloudEntry[] = [];
    let body = (await this.rpc('files/list_folder', { path: folder ? folder.id : '', limit: 2000 })) as {
      entries: DropboxEntry[];
      cursor: string;
      has_more: boolean;
    };
    for (;;) {
      for (const e of body.entries) {
        if (e['.tag'] === 'folder') out.push({ id: e.id, name: e.name, kind: 'folder' });
        else if (e['.tag'] === 'file') out.push({ id: e.id, name: e.name, kind: 'file', size: e.size });
      }
      if (!body.has_more) break;
      body = (await this.rpc('files/list_folder/continue', { cursor: body.cursor })) as typeof body;
    }
    return out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'folder' ? -1 : 1));
  }

  async download(file: CloudEntry, signal?: AbortSignal): Promise<Uint8Array> {
    // Dropbox ids are ASCII ("id:..."), so the JSON header needs no escaping.
    const res = await fetch('https://content.dropboxapi.com/2/files/download', {
      method: 'POST',
      headers: { ...this.auth(), 'Dropbox-API-Arg': JSON.stringify({ path: file.id }) },
      signal,
    });
    this.check(res.status);
    return new Uint8Array(await res.arrayBuffer());
  }

  private auth() {
    if (!this.token) throw new AuthExpiredError(this.label);
    return { Authorization: `Bearer ${this.token}` };
  }

  private check(status: number) {
    if (status === 403) throw new Error('Dropbox refused access. For a shared link, ask the owner to share it with your account.');
    if (status === 401) {
      this.token = null;
      throw new AuthExpiredError(this.label);
    }
    if (status >= 400) throw new Error(`Dropbox returned ${status}.`);
  }

  private async rpc(endpoint: string, args: object): Promise<unknown> {
    const res = await fetch(`https://api.dropboxapi.com/2/${endpoint}`, {
      method: 'POST',
      headers: { ...this.auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    this.check(res.status);
    return res.json();
  }
}

export const dropbox = new DropboxProvider();

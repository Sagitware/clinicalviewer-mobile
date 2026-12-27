/**
 * Downloads from a pasted link. Dropbox and Google Drive share links open a web page, so they
 * are turned into direct downloads; when the link is private (or a Drive folder), the app
 * signs in to that service and fetches it through its API with the user's own access.
 */
import type { NamedBytes } from '../archive';
import { dropbox } from './dropbox';
import { googleDrive } from './googleDrive';
import { downloadAll, planImport } from './importer';
import type { CloudEntry, CloudProvider } from './types';

export const MAX_LINK_BYTES = 1024 * 1024 * 1024;

export interface LinkDownload {
  items: NamedBytes[];
  failed: { name: string; reason: string }[];
}

/** Thrown when the public download didn't give us the file and a sign-in is the next step. */
class NeedsAccess extends Error {}

export async function downloadLink(url: URL): Promise<LinkDownload> {
  const host = url.hostname.toLowerCase();
  if (host === 'dropbox.com' || host.endsWith('.dropbox.com') || host === 'db.tt') return fromDropbox(url);
  if (host === 'drive.google.com' || host === 'docs.google.com' || host === 'drive.usercontent.google.com') return fromDrive(url);
  const file = await fetchFile(url.toString(), lastSegment(url));
  return { items: [file], failed: [] };
}

/* ---------- Generic ---------- */

function lastSegment(url: URL): string {
  try {
    return decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '');
  } catch {
    return '';
  }
}

/** File name from Content-Disposition (RFC 6266), if the server sent one. */
function dispositionName(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // Fall through to the plain form.
    }
  }
  return /filename\s*=\s*"?([^";]+)"?/.exec(header)?.[1]?.trim() ?? null;
}

/**
 * Fetches a direct link. Sign-in pages and share pages come back as HTML (often with status 200),
 * so those are reported as NeedsAccess rather than imported as a broken file.
 */
async function fetchFile(url: string, fallbackName: string): Promise<NamedBytes> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new Error("Couldn't reach the link. Check the address and the network connection.");
  }
  if (res.status === 401 || res.status === 403) {
    throw new NeedsAccess(`The link needs a sign-in (HTTP ${res.status}). Use a link that anyone can open, or import from Google Drive or Dropbox under Connected storage.`);
  }
  if (res.status === 404) throw new NeedsAccess('Nothing was found at this link (HTTP 404). It may have expired or need a sign-in.');
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
  if ((res.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html')) {
    throw new NeedsAccess('The link opens a web page, not a file. Use a direct download link to a DICOM file or .zip.');
  }
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > MAX_LINK_BYTES) throw new Error('The file is larger than 1 GB.');
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { name: dispositionName(res.headers.get('content-disposition')) || fallbackName || 'download', bytes };
}

/** Downloads every file under the given folders through a provider's API. */
async function folderThroughApi(provider: CloudProvider, folders: CloudEntry[]): Promise<LinkDownload> {
  const plan = await planImport(provider, folders, () => undefined, { cancelled: false });
  if (plan.files.length === 0) throw new Error('The shared folder has no files that could be DICOM.');
  if (plan.bytes > MAX_LINK_BYTES) throw new Error('The shared folder holds more than 1 GB.');
  return downloadAll(provider, plan.files, () => undefined, new AbortController());
}

/* ---------- Dropbox ---------- */

/**
 * Dropbox links: /s/… and /scl/fi/… are files, /sh/… and /scl/fo/… are folders. Setting dl=1
 * downloads a public link directly (folders as a zip); private links go through the API.
 */
async function fromDropbox(url: URL): Promise<LinkDownload> {
  const isFolder = /^\/(sh|scl\/fo)\//.test(url.pathname);
  const direct = new URL(url.toString());
  direct.searchParams.delete('raw');
  direct.searchParams.set('dl', '1');
  try {
    const file = await fetchFile(direct.toString(), lastSegment(url) + (isFolder ? '.zip' : ''));
    return { items: [file], failed: [] };
  } catch (e) {
    if (!(e instanceof NeedsAccess)) throw e;
    if (!dropbox.configured) {
      throw new Error(`${e.message} Signing in to Dropbox to open private links needs a build with Dropbox set up.`);
    }
  }
  // The share link without dl / raw is what the API expects (rlkey must stay).
  const link = new URL(url.toString());
  link.searchParams.delete('dl');
  link.searchParams.delete('raw');
  const shared = link.toString();
  await dropbox.ensureSharingAccess();
  if (!isFolder) return { items: [await dropbox.downloadShared(shared)], failed: [] };

  const provider: CloudProvider = {
    id: 'dropbox',
    label: 'Dropbox',
    configured: true,
    account: () => dropbox.account(),
    restore: () => dropbox.restore(),
    signIn: () => dropbox.signIn(),
    signOut: () => dropbox.signOut(),
    list: (folder) => dropbox.listShared(shared, folder?.id ?? ''),
    download: async (file, signal) => (await dropbox.downloadShared(shared, file.id, signal)).bytes,
  };
  return folderThroughApi(provider, [{ id: '', name: lastSegment(url) || 'Shared folder', kind: 'folder' }]);
}

/* ---------- Google Drive ---------- */

interface DriveLink {
  id: string;
  folder: boolean;
  resourceKey?: string;
}

/** Reads the file or folder id from the usual Drive link shapes. */
function parseDriveLink(url: URL): DriveLink | null {
  const resourceKey = url.searchParams.get('resourcekey') ?? undefined;
  const folder = /\/folders\/([\w-]{10,})/.exec(url.pathname);
  if (folder) return { id: folder[1], folder: true, resourceKey };
  const file = /\/(?:file\/)?d\/([\w-]{10,})/.exec(url.pathname);
  if (file) {
    if (/^\/(document|spreadsheets|presentation|forms)\//.test(url.pathname)) return null;
    return { id: file[1], folder: false, resourceKey };
  }
  const id = url.searchParams.get('id');
  return id ? { id, folder: false, resourceKey } : null;
}

async function fromDrive(url: URL): Promise<LinkDownload> {
  const link = parseDriveLink(url);
  if (!link) throw new Error("This Google link isn't a Drive file or folder. Google Docs, Sheets and Slides can't hold DICOM images.");

  if (!link.folder) {
    // Public files: the direct download endpoint (confirm=t skips the large-file virus-scan page).
    const direct = new URL('https://drive.usercontent.google.com/download');
    direct.searchParams.set('id', link.id);
    direct.searchParams.set('export', 'download');
    direct.searchParams.set('confirm', 't');
    if (link.resourceKey) direct.searchParams.set('resourcekey', link.resourceKey);
    try {
      return { items: [await fetchFile(direct.toString(), 'download')], failed: [] };
    } catch (e) {
      if (!(e instanceof NeedsAccess)) throw e;
      if (!googleDrive.configured) {
        throw new Error(`${e.message} Signing in to Google to open private links needs a build with Google Drive set up.`);
      }
    }
  } else if (!googleDrive.configured) {
    throw new Error('Google Drive folders can only be downloaded after signing in to Google, which this build doesn’t have set up. Share a .zip of the folder instead.');
  }

  await googleDrive.ensureSignedIn();
  const entry = await googleDrive.entry(link.id, link.resourceKey);
  if (entry.kind === 'folder') return folderThroughApi(googleDrive, [entry]);
  if ((entry.size ?? 0) > MAX_LINK_BYTES) throw new Error('The file is larger than 1 GB.');
  return { items: [{ name: entry.name, bytes: await googleDrive.download(entry) }], failed: [] };
}

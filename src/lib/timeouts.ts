/** How long "Test connection" waits for the server before reporting that it didn't answer. */
export const CONNECTION_TEST_TIMEOUT_MS = 10_000;

/** "10 seconds" for a timeout in milliseconds. */
export function describeTimeout(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${s} second${s === 1 ? '' : 's'}`;
}

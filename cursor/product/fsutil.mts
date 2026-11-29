// File replacement that survives Windows' short-lived locks. A rename onto a file that an indexer,
// antivirus scanner or a concurrent reader holds open fails for a moment with EPERM, EACCES or EBUSY;
// the same codes on POSIX mean a real permission problem, so only Windows retries.
import { renameSync } from 'node:fs';

const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
const cell = new Int32Array(new SharedArrayBuffer(4));

type Options = {os?: string; attempts?: number; wait?: (ms: number) => void};

// Runs `replace` (normally a rename of a temporary file onto its target) and retries transient
// Windows failures with doubling waits: 10, 20, 40 … capped at 200 ms, about 1,3 s over 10 attempts.
// The last error is thrown unchanged, so callers keep their own cleanup and error handling.
export function replaceWithRetry(replace: () => void, options: Options = {}) {
  const windows = (options.os ?? process.platform) === 'win32';
  const attempts = windows ? Math.max(1, options.attempts ?? 10) : 1;
  const wait = options.wait ?? ((ms: number) => { Atomics.wait(cell, 0, 0, ms); });
  for (let attempt = 1; ; attempt++) {
    try {
      replace();
      return;
    } catch (error: any) {
      if (attempt >= attempts || !TRANSIENT.has(error?.code)) throw error;
      wait(Math.min(200, 10 * 2 ** (attempt - 1)));
    }
  }
}

export function renameWithRetry(from: string, to: string, options: Options = {}) {
  replaceWithRetry(() => renameSync(from, to), options);
}

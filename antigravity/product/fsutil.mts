// File replacement that survives Windows' short-lived locks. A rename onto a file that an indexer,
// antivirus scanner or a concurrent reader holds open fails for a moment with EPERM, EACCES or EBUSY;
// the same codes on POSIX mean a real permission problem, so only Windows retries.
import { realpathSync, renameSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

// The real path of `path`, also for one that does not exist yet (a file about to be written): the
// nearest existing folder's real path with the rest appended. A symlink (macOS /var is /private/var,
// a Windows junction) then compares equal to its target; path checks try the spelling first, then this.
export function realPath(path: string) {
  const full = resolve(path);
  for (let dir = full, rest: string[] = []; ; rest.unshift(basename(dir)), dir = dirname(dir)) {
    try { return join(realpathSync(dir), ...rest); } catch { /* not there yet: try its folder */ }
    if (dirname(dir) === dir) return full;
  }
}

// Whether the module at `url` is the program node started. Node loads the main module from its real
// path, while argv[1] keeps the spelling it was given: started through a symlink (macOS /var is
// /private/var) the two differ, and a plain comparison never ran the program.
export function isMain(url: string, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const file = fileURLToPath(url);
  if (resolve(argv1) === file) return true;
  try { return realpathSync(argv1) === file; } catch { return false; }
}

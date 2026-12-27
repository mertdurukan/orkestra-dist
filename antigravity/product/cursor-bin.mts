import {existsSync, readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

// ADR-0586: on macOS and Linux the installer keeps each version in ~/.local/share/cursor-agent/versions and links
// `cursor-agent` on PATH to the newest; another CLI's installer can take that link (Grok's did on 12.12.2026).
export function cursorInstall(home = homedir()): string | null {
  const dir = join(home, '.local', 'share', 'cursor-agent', 'versions');
  try {
    for (const version of readdirSync(dir).sort().reverse()) if (existsSync(join(dir, version, 'cursor-agent'))) return join(dir, version, 'cursor-agent');
  } catch { /* not installed this way */ }
  return null;
}

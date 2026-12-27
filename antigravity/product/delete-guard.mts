// Recursive deletes that can take the user's own data (ADR-0589). Every other delete passes (ADR-0546).
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {commandStart, placePath, segments, withoutBodies} from './shell-lines.mts';

type Word = {text: string; dynamic: boolean};
const HOME_FOLDERS = new Set(['.claude', '.orkestra', '.ssh', '.gnupg', '.config', '.gemini', '.cursor', '.codex', 'desktop', 'documents',
  'downloads', 'library', 'pictures', 'movies', 'music', 'videos', 'appdata', 'onedrive']);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function valued(path: string): boolean {
  const home = homedir(), parent = dirname(path);
  if (same(path, home) || (home + '/').replaceAll('\\', '/').toLowerCase().startsWith(path.replaceAll('\\', '/').replace(/\/$/, '').toLowerCase() + '/')) return true;
  if (same(path, join(home, '.claude', 'projects'))) return true;
  return same(parent, home) && (HOME_FOLDERS.has(path.slice(parent.length + 1).toLowerCase()) || existsSync(join(path, '.git')));
}
// The targets of a recursive delete; null for any other command.
function deleted(words: Word[]): Word[] | null {
  const program = words[0]?.dynamic ? '' : words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
  const rest = words.slice(1), has = (flag: RegExp) => rest.some(word => flag.test(word.text));
  if (program === 'rm' ? has(/^(?:-[a-z]*r[a-z]*|--recursive)$/i) : /^(?:remove-item|ri)$/.test(program ?? '') ? has(/^-r/i) : false)
    return rest.filter(word => !word.text.startsWith('-'));
  if (/^(?:rd|rmdir)$/.test(program ?? '') && has(/^\/s$/i)) return rest.filter(word => !/^\/[a-z]$/i.test(word.text));
  if (program === 'find' && has(/^-delete$/) && !has(/^-(?:i?name|i?path|i?regex|empty|m?maxdepth|mtime|mmin|size|newer)/)) return rest.slice(0, 1);
  return null;
}
// Why a line's recursive delete is refused, as the text of the refusal; null when it passes.
export function unsafeDelete(command: string | undefined, cwd: string): string | null {
  if (!command || !/\b(?:rm|ri|rd|rmdir|remove-item|find)\b/i.test(command)) return null;
  // `directory` is null once a `cd` cannot be placed; `loose` is that cd's variable when it can be empty.
  let directory: string | null = cwd, loose: string | null = null;
  const frames: [string | null, string | null][] = [];
  for (const segment of segments(withoutBodies(command))) {
    if (segment.group === '(') { frames.push([directory, loose]); continue; }
    if (segment.group === ')') { [directory, loose] = frames.pop() ?? [directory, loose]; continue; }
    const words = commandStart(segment.words).words;
    if (!words[0]?.dynamic && /^(?:cd|chdir|pushd|set-location|sl|push-location)$/i.test(words[0]?.text ?? '')) {
      const place = words[1] ? placePath(words[1]) : homedir();
      loose = place === null && !/:\?/.test(words[1].text) ? words[1].text : place && !isAbsolute(place) ? loose : null;
      directory = place === null || directory === null && !isAbsolute(place) ? null : resolve(directory ?? '/', place);
      continue;
    }
    for (const word of deleted(words) ?? []) {
      // `$S/` and `$S/*` are the root folder when S is empty; `$S` alone is then nothing.
      if (/^\$\{?\w+\}?[\\/]\*?$/.test(word.text) && placePath(word) === null) return '`' + word.text + '` is the root folder when the variable is empty';
      const place = placePath({...word, text: word.text.replace(/(^|[\\/])(?:\.?\*|\.\[!\.\]\*)$/, '$1') || '.'});
      if (place === null) continue;
      if (!isAbsolute(place) && loose) return '`' + word.text + '` is deleted in the wrong folder when `' + loose + '` is empty (`cd` then goes to the home folder)';
      if (!isAbsolute(place) && directory === null) continue;
      const path = resolve(directory ?? '/', place);
      if (valued(path)) return '`' + path + '` holds the user\'s own data';
    }
  }
  return null;
}
// RTK's hook turns `S=/x/task; cd $S` into `rtk S=/x/task; cd $S` when the path ends in a tool name it filters:
// S stays empty (rtk-ai/rtk#5420; it deleted ~/.claude on 27.12.2026). RTK itself says when it would.
export function rtkBreaks(command: string | undefined): boolean {
  if (!command || !/(?:^|[\s;&|(])\w+=["']?[^\s;&|]*\//.test(command)) return false;
  const run = spawnSync('rtk', ['hook', 'check', command], {encoding: 'utf8', timeout: 1000, windowsHide: true});
  return /(?:^|[\n;&|(])\s*rtk\s+\w+=/.test(run.stdout ?? '');
}

// Reads a shell line: its segments and words, the programs it runs, the files it writes and prints.
import {globSync, readFileSync, statSync} from 'node:fs';
import {isAbsolute, join, relative, resolve} from 'node:path';
import {homedir, tmpdir} from 'node:os';
import {realPath} from './fsutil.mts';

// Literal assignments on a command line, shell (`W=/x`, `export W="x"`), PowerShell (`$f = "x"`) and
// inline code (`p = 'x'`). A name assigned twice, by an expression, by a compound operator or by a loop,
// `with ... as`, `read` has no value.
export function bindings(command: string) {
  const values = new Map<string, string | null>();
  for (const match of command.matchAll(/\b(?:for(?:each)?\s*\(?\s*\$?|as\s+|read\s+(?:-\w+\s+)*)([A-Za-z_]\w*)/gi))
    values.set(match[1].toLowerCase(), null);
  const pattern = /(?:^|[\s;&|(])\$?(env:)?([A-Za-z_]\w*)(\s*)([+\-*/.|&?:]?)=(?![=~])(\s*)/gi;
  for (let match; (match = pattern.exec(command));) {
    const rest = command.slice(pattern.lastIndex);
    const quoted = /^(?:"([^"]*)"|'([^']*)')(?=[\s;&|),]|$)/.exec(rest);
    const bare = !match[3] && !match[5] ? /^[^\s;&|'"`()]+(?=[\s;&|)]|$)/.exec(rest) : null;
    // An unquoted index or attribute is code, no path: `p=sys.argv[1]` was the path `sys.argv[1]`, so
    // `python -c "p=sys.argv[1];open(p,'w')" ~/.orkestra/config/device.yaml` passed (ADR-0461).
    const code = bare && /[[\]]|^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(bare[0]);
    const value = match[4] || code ? null : quoted ? quoted[1] ?? quoted[2] : bare ? bare[0] : null;
    const name = (match[1] ?? '').toLowerCase() + match[2].toLowerCase();
    values.set(name, values.has(name) && values.get(name) !== value ? null : value);
  }
  return values;
}
// A target's text with its variables replaced; null when one has no known value (or a substitution remains).
export function expand(text: string, values: Map<string, string | null>, depth = 0): string | null {
  if (depth > 4) return null;
  const bare = /^[A-Za-z_]\w*$/.test(text) ? values.get(text.toLowerCase()) : undefined;
  if (bare !== undefined) return bare === null ? null : expand(bare, values, depth + 1);
  let unknown = false;
  // A date stamp whose format holds no separator stays inside its file name (`"$p.bak_$(Get-Date -Format yyyyMMdd)"`).
  const out = text.replace(/\$\((?:Get-Date\s+-Format|date\s+\+)\s*(['"]?)[\w.:%-]*\1\s*\)/gi, '0')
    .replace(/\$\{([A-Za-z_]\w*)\}|\$(env:)?([A-Za-z_]\w*)(?!:)/gi, (_, braced, env, plain) => {
    const name = (braced ?? plain).toLowerCase(), key = env ? 'env:' + name : name;
    // The temp and home folders the shell gives every command, unless the line assigns the name
    // (`cat > "$TEMP/x.mts"` was refused, ADR-0461).
    const value = values.has(key) ? values.get(key)
      : /^(?:temp|tmp|tmpdir)$/.test(name) ? tmpdir() : /^(?:home|userprofile)$/.test(name) ? homedir() : undefined;
    const inner = value == null ? null : expand(value, values, depth + 1);
    if (inner === null) unknown = true;
    return inner ?? '';
  });
  return unknown || /[$`\x01]|%\w+%/.test(out) ? null : out;
}
export function within(parent: string, child: string): boolean {
  const difference = relative(resolve(parent).toLowerCase(), resolve(child).toLowerCase());
  if (difference === '' || (!difference.startsWith('..') && !isAbsolute(difference))) return true;
  const [p, c] = [realPath(parent), realPath(child)];   // the same folder through a symlink (ADR-0507)
  return (p !== resolve(parent) || c !== resolve(child)) && within(p, c);
}
// ---- scope boundary (ADR-0365 S1, S2) ------------------------------------------------------------
// Write candidates the file-tool gate does not see: shell writers, patch tools, MCP file writes and
// unknown tools with a path argument. Targets are absolute paths; `unresolved` marks a write whose
// target cannot be placed (variable, subshell, missing argument), which counts as a breach.
// `open` keeps each target that could not be placed: its text (a variable, `~/x`; null when none) and the
// folder then current (null when unknown).
export type Candidate = {targets: string[]; unresolved: boolean; open: {text: string | null; directory: string | null}[]};
export type Word = {text: string; dynamic: boolean};
// `piped`: the command's stdin is a pipe or an input redirection, not a heredoc.
type Segment = {words: Word[]; redirects: (Word | null)[]; group?: '(' | ')'; piped?: boolean; heredocs?: number};
const NULL_DEVICE = /^(?:\/dev\/null|nul|\$null)$/i;
// Heredoc bodies and PowerShell here-strings are data for the command, not commands.
// `bodies` collects them for a program that reads its code from stdin (`python - <<EOF`); `expanding`
// collects those the shell still expands (`<<EOF` unquoted, `@"..."@`), whose substitutions run (ADR-0454).
export function withoutBodies(command: string, bodies?: string[], expanding?: string[]) {
  // A here-string reaches a program through a pipe (`$py = @'...'@; $py | python -`), so it is a body too.
  const text = command.replace(/@(['"])\r?\n([\s\S]*?)\r?\n\1@/g, (_, quote: string, body: string) => {
    bodies?.push(body);
    if (quote === '"') expanding?.push(body);
    return "''";
  });
  const lines = text.split(/\r?\n/), kept: string[] = [];
  let pending: {word: string; dash: boolean; quoted: boolean}[] = [], body: string[] = [];
  for (const line of lines) {
    if (pending.length) {
      const head = pending[0];
      if ((head.dash ? line.trim() : line) === head.word) {
        pending.shift(); bodies?.push(body.join('\n'));
        if (!head.quoted) expanding?.push(body.join('\n'));
        body = [];
      }
      else body.push(line);
      continue;
    }
    kept.push(line);
    // Only a `<<` outside quotes opens a heredoc (`echo "<<EOF"` is text).
    let quote = '';
    for (let index = 0; index < line.length; index++) {
      const char = line[index];
      if (quote) { if (char === quote) quote = ''; else if (char === '\\' && quote === '"') index++; continue; }
      if (char === "'" || char === '"') { quote = char; continue; }
      if (char !== '<' || line[index + 1] !== '<' || line[index - 1] === '<' || line[index + 2] === '<') continue;
      const match = /^<<(-?)\s*(?:(['"]?)([A-Za-z_][\w-]*)\2|\\([A-Za-z_][\w-]*))/.exec(line.slice(index));
      if (match) { pending.push({word: match[3] ?? match[4], dash: match[1] === '-', quoted: !!(match[2] || match[4])}); index += match[0].length - 1; }
    }
  }
  return kept.join('\n');
}
// A small shell reader: words with their quoting, command separators and output redirections.
// `text` comes without heredoc bodies (`withoutBodies`).
export function segments(text: string): Segment[] {
  const result: Segment[] = [];
  let segment: Segment = {words: [], redirects: []};
  let word: Word | null = null, redirect = false, input = false;
  const finish = () => {
    if (!word) return;
    if (redirect) segment.redirects.push(word);
    else if (!input) segment.words.push(word);
    word = null; redirect = false; input = false;
  };
  const split = () => {
    finish();
    if (redirect) segment.redirects.push(null);
    redirect = false; input = false;
    if (segment.words.length || segment.redirects.length) result.push(segment);
    segment = {words: [], redirects: []};
  };
  const append = (chunk: string, dynamic = false) => {
    word ??= {text: '', dynamic: false};
    word.text += chunk; word.dynamic ||= dynamic;
  };
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      const stop = end < 0 ? text.length : end;
      append(text.slice(index + 1, stop)); index = stop; continue;
    }
    if (char === '"') {
      // Bash escapes `\"` and `\\`, PowerShell escapes with a backtick and keeps `\` literal. Read
      // with the bash escapes first; a string that then never closes is a PowerShell one.
      const read = (bash: boolean) => {
        let chunk = '', dynamic = false, at = index + 1;
        for (; at < text.length && text[at] !== '"'; at++) {
          if (bash && text[at] === '\\' && (text[at + 1] === '"' || text[at + 1] === '\\')) { chunk += text[++at]; continue; }
          if (text[at] === '`' && text[at + 1] !== undefined) { chunk += text[++at]; dynamic ||= !'"`$'.includes(text[at]); continue; }
          if (text[at] === '$') dynamic = true;
          chunk += text[at];
        }
        return {chunk, dynamic, at};
      };
      let quoted = read(true);
      if (quoted.at >= text.length) { const plain = read(false); if (plain.at < text.length) quoted = plain; }
      append(quoted.chunk, quoted.dynamic); index = quoted.at; continue;
    }
    // A PowerShell backtick before a quote outside a string escapes it.
    if (char === '`' && (text[index + 1] === '"' || text[index + 1] === "'")) { append(text[++index]); continue; }
    if (char === '$' && text[index + 1] === '(') {
      let depth = 0, at = index + 1;
      for (; at < text.length; at++) { if (text[at] === '(') depth++; else if (text[at] === ')' && --depth === 0) break; }
      append(text.slice(index, at + 1), true); index = at; continue;
    }
    // PowerShell's null variable is a fixed name, not a value: `2>$null` is the null device.
    if (char === '$' && /^\$null(?![\w:])/i.test(text.slice(index))) { append(text.slice(index, index + 5)); index += 4; continue; }
    if (char === '$' || char === '`') { append(char, true); continue; }
    // A comment runs to the line end; `#` inside a word is text.
    if (char === '#' && !word) { while (index + 1 < text.length && text[index + 1] !== '\n') index++; continue; }
    // Bash escapes: `\ ` keeps a space in the word, `\` before a line break continues the line.
    if (char === '\\' && text[index + 1] === '\n') { index++; continue; }
    if (char === '\\' && (text[index + 1] === ' ' || text[index + 1] === '\t')) { append(text[++index]); continue; }
    if (/\s/.test(char) && char !== '\n') { finish(); continue; }
    // A brace inside a word is text (`repos/{owner}/{repo}` of gh api, ADR-0561); only a word's own brace groups.
    if (char === '\n' || char === ';' || char === '|' || char === '{' && !word || char === '}' && !word?.text.includes('{')) {
      split();
      if (char === '|' && text[index + 1] !== '|' && text[index - 1] !== '|') segment.piped = true;
      continue;
    }
    // A subshell: a marker segment opens and closes it, so its `cd` does not leak out.
    if (char === '(' || char === ')') { split(); result.push({words: [], redirects: [], group: char}); continue; }
    if (char === '&') {
      if (text[index + 1] === '>') { finish(); redirect = true; index += text[index + 2] === '>' ? 2 : 1; continue; }
      split(); continue;
    }
    // PowerShell `*>` and `*>>` redirect every stream.
    if (char === '*' && !word && text[index + 1] === '>') continue;
    if (char === '>') {
      if (text[index + 1] === '=') { append('>='); index++; continue; }
      if (word && /^\d$/.test(word.text) && !word.dynamic) word = null;
      finish();
      if (text[index + 1] === '>' || text[index + 1] === '|') index++;
      if (text[index + 1] === '&') {
        index++;
        // `>&2` joins a stream; `>& file` writes the file.
        if (/[\d-]/.test(text[index + 1] ?? '')) { while (/[\d-]/.test(text[index + 1] ?? '')) index++; continue; }
      }
      redirect = true; continue;
    }
    if (char === '<') {
      finish();
      let count = 1;
      while (text[index + 1] === '<') { index++; count++; }
      // `< file` and a here-string `<<< "$code"` feed stdin; `<<` is a heredoc, `<(...)` an argument.
      if (count === 3 || count === 1 && text[index + 1] !== '(') segment.piped = true;
      if (count === 2) segment.heredocs = (segment.heredocs ?? 0) + 1;
      input = true; continue;
    }
    append(char);
  }
  split();
  return result;
}
// The bodies a program reads from stdin: its own heredocs. A text another command of the line writes
// (`cat > a.mts <<'E' ... E` before `python - <<'E'`) was read as that program's code and asked for approval.
// With none of its own (a pipe, a group, a here-string), or bodies that cannot be paired, it is every body.
export function stdinBodies(list: Segment[], at: Segment, bodies: string[]): string[] {
  const counts = list.map(item => item.heredocs ?? 0), before = list.indexOf(at);
  if (!at.heredocs || counts.reduce((sum, count) => sum + count, 0) !== bodies.length) return bodies;
  const start = counts.slice(0, before).reduce((sum, count) => sum + count, 0);
  return bodies.slice(start, start + at.heredocs);
}
const SWITCH = /^--?[A-Za-z]/;
const PS_VALUES = new Set(['value','itemtype','encoding','destination','path','literalpath','filepath','name','include',
  'exclude','filter','newname','width','erroraction','stream','delimiter','target','credential','variable','outfile','uri','destinationpath','method','body','headers','contenttype']);
const PS_ALIASES: Record<string, string> = {ni:'new-item', ri:'remove-item', cpi:'copy-item', mi:'move-item', rni:'rename-item',
  ren:'rename-item', ac:'add-content', iwr:'invoke-webrequest', irm:'invoke-restmethod'};
export function powershellArgs(words: Word[]) {
  const named: Record<string, Word> = {}, positional: Word[] = [];
  for (let index = 0; index < words.length; index++) {
    const item = words[index];
    if (!item.dynamic && /^-[A-Za-z]/.test(item.text)) {
      const [name, inline] = item.text.slice(1).toLowerCase().split(/:(.*)/s);
      if (inline !== undefined) named[name] = {text: inline, dynamic: item.dynamic};
      else if (PS_VALUES.has(name) && index + 1 < words.length) named[name] = words[++index];
      continue;
    }
    positional.push(item);
  }
  return {named, positional};
}
// Targets a single command writes, as words; `null` in the list marks a missing target.
// Words before the command itself: shell keywords, wrappers that run the next word, their switches.
const PREFIX = new Set(['then','do','else','elif','if','while','until','!','time','exec','command','builtin','nohup','env','sudo','doas','nice','ionice','stdbuf','timeout']);
// The command a segment runs, for every reader of a segment (ADR-0458): before, only writerTargets skipped
// these words, so `do python -c "open(...,'w')"` and `sudo node -e ...` hid their code from the
// configuration gate. `fed`: xargs runs the command with words from its input.
export function commandStart(words: Word[]): {words: Word[]; fed: boolean} {
  let fed = false;
  for (;;) {
    const first = words[0];
    if (!first) break;
    // `VAR=x cmd` (bash) and `$x = cmd` (PowerShell) assign; the command follows.
    if (!first.dynamic && /^\w+=/.test(first.text)) { words = words.slice(1); continue; }
    if (/^\$[\w:]+$/.test(first.text) && words[1]?.text === '=') { words = words.slice(2); continue; }
    if (/^\$[\w:]+=$/.test(first.text)) { words = words.slice(1); continue; }
    const lower = first.text.toLowerCase();
    if (!first.dynamic && (PREFIX.has(lower) || lower === 'xargs')) {
      fed ||= lower === 'xargs';
      words = words.slice(1);
      // The wrapper's own switches and their values (`sudo -u me`, `nice -n 5`, `timeout 10`).
      while (words[0] && !words[0].dynamic && (/^-/.test(words[0].text) || /^\d+[smhd]?$/.test(words[0].text))) {
        const option = words[0].text;
        words = words.slice(1);
        if (/^-[unCgpIsLPEdaf]$/.test(option) && words[0] && !(lower === 'xargs' && option === '-0')) words = words.slice(1);
      }
      continue;
    }
    break;
  }
  return {words, fed};
}
function writerTargets(words: Word[]): (Word | null)[] | null {
  const start = commandStart(words), fed = start.fed;
  words = start.words;
  if (!words[0] || words[0].dynamic) return null;
  // xargs hands the writer targets from its input: they cannot be placed.
  if (fed) { const found = writerTargets(words); return found && found.map(() => null); }
  const head = words[0].text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
  const name = PS_ALIASES[head] ?? head;
  const rest = words.slice(1);
  // Operands: switches (`-f`, `--force`, `/q`) are dropped; after `--` every word is an operand.
  const plain = (list: Word[]) => {
    const end = list.findIndex(item => !item.dynamic && item.text === '--');
    const before = end < 0 ? list : list.slice(0, end), after = end < 0 ? [] : list.slice(end + 1);
    return [...before.filter(item => item.dynamic || !(SWITCH.test(item.text) || /^\/[a-z]$/i.test(item.text))), ...after];
  };
  const all = (list: Word[]) => list.length ? list : [null];
  switch (name) {
    case 'sed': {
      if (!rest.some(item => !item.dynamic && (/^-[A-Za-z]*i/.test(item.text) || item.text === '--in-place' || item.text.startsWith('--in-place=')))) return null;
      const files: Word[] = [];
      let script = rest.some(item => /^(?:-[A-Za-z]*[ef]|--expression|--file)$/.test(item.text));
      for (let index = 0; index < rest.length; index++) {
        const item = rest[index];
        if (!item.dynamic && /^(?:-[A-Za-z]*[ef]|--expression|--file)$/.test(item.text)) { index++; continue; }
        if (!item.dynamic && item.text.startsWith('-')) continue;
        if (!script) { script = true; continue; }
        files.push(item);
      }
      return all(files);
    }
    case 'tee': return plain(rest);
    case 'cp': case 'copy': case 'mv': case 'move': {
      // `-t DIR` / `--target-directory=DIR` names the destination; every operand is then a source.
      let target: Word | null | undefined, operands: Word[] = [];
      for (let index = 0; index < rest.length; index++) {
        const item = rest[index], text = item.dynamic ? '' : item.text;
        if (text === '-t' || text === '--target-directory') { target = rest[++index] ?? null; continue; }
        const inline = /^(?:--target-directory=|-t)(.+)$/.exec(text);
        if (inline && !text.startsWith('--') || text.startsWith('--target-directory=')) { target = {text: inline![1], dynamic: false}; continue; }
        operands.push(item);
      }
      operands = plain(operands);
      const moves = name === 'mv' || name === 'move';
      if (target !== undefined) return moves ? [...operands, target] : [target];
      return operands.length >= 2 ? (moves ? operands : [operands.at(-1)!]) : [null];
    }
    case 'tee-object': {
      const {named, positional} = powershellArgs(rest);
      if (named.variable) return null;
      return [named.filepath ?? named.literalpath ?? named.path ?? positional[0] ?? null];
    }
    case 'rm': case 'trash': case 'del': case 'erase': case 'unlink': case 'rmdir': case 'rd': case 'touch': case 'mkdir': case 'md':
      return all(plain(rest));
    case 'git': {
      const sub = rest[0]?.text.toLowerCase(), args = rest.slice(1);
      if (sub === 'mv' || sub === 'rm') return all(plain(args));
      // `checkout -- FILE` rewrites files (a branch switch is no file write here); `restore` rewrites
      // the working tree unless it only touches the index.
      if (sub === 'checkout') { const end = args.findIndex(item => item.text === '--'); return end < 0 ? null : all(args.slice(end + 1)); }
      if (sub === 'restore') {
        const flags = args.filter(item => !item.dynamic).map(item => item.text);
        if (flags.some(text => /^(?:-S|--staged)$/.test(text)) && !flags.some(text => /^(?:-W|--worktree)$/.test(text))) return null;
        const files: Word[] = [];
        for (let index = 0; index < args.length; index++) {
          if (/^(?:-s|--source)$/.test(args[index].text)) { index++; continue; }
          if (!args[index].dynamic && args[index].text.startsWith('-') && args[index].text !== '--') continue;
          if (args[index].text !== '--') files.push(args[index]);
        }
        return all(files);
      }
      return null;
    }
    // `perl -i` / `ruby -i` edit in place like `sed -i`.
    case 'perl': case 'ruby': {
      if (!rest.some(item => !item.dynamic && /^-[A-Za-z]*i/.test(item.text))) return null;
      const files: Word[] = [];
      let script = rest.some(item => /^-[A-Za-z]*e$/.test(item.text));
      for (let index = 0; index < rest.length; index++) {
        const item = rest[index];
        if (!item.dynamic && /^-[A-Za-z]*e$/.test(item.text)) { index++; continue; }
        if (!item.dynamic && item.text.startsWith('-')) continue;
        if (!script) { script = true; continue; }
        files.push(item);
      }
      return all(files);
    }
    case 'ln': case 'install': { const list = plain(rest); return list.length >= 2 ? [list.at(-1)!] : [null]; }
    case 'truncate': {
      const files: Word[] = [];
      for (let index = 0; index < rest.length; index++) {
        if (/^(?:-s|--size|-r|--reference)$/.test(rest[index].text)) { index++; continue; }
        if (!SWITCH.test(rest[index].text) || rest[index].dynamic) files.push(rest[index]);
      }
      return all(files);
    }
    case 'dd': { const out = rest.find(item => item.text.startsWith('of=')); return out ? [{...out, text: out.text.slice(3)}] : null; }
    case 'xcopy': case 'robocopy': {
      const list = rest.filter(item => item.dynamic || !/^\/[A-Za-z]+(?::\S*)?$/.test(item.text));
      return [list[1] ?? null];
    }
    case 'curl': case 'wget': {
      for (let index = 0; index < rest.length; index++) {
        const text = rest[index].dynamic ? '' : rest[index].text;
        if (name === 'curl' ? /^(?:-o|--output)$/.test(text) : /^(?:-O|--output-document)$/.test(text)) {
          const out = rest[index + 1] ?? null;
          return out && out.text === '-' ? null : [out];
        }
        const inline = name === 'curl' ? /^--output=(.+)$/.exec(text) : /^(?:--output-document=|-O)(.+)$/.exec(text);
        if (inline) return inline[1] === '-' ? null : [{text: inline[1], dynamic: false}];
      }
      // `curl -O` and plain `wget` name the file after the URL, in the working directory.
      return name === 'wget' || rest.some(item => /^(?:-O|--remote-name|-[A-Za-z]*O)$/.test(item.text)) ? [{text: '.', dynamic: false}] : null;
    }
    case 'invoke-webrequest': case 'invoke-restmethod': {
      const {named} = powershellArgs(rest);
      return named.outfile ? [named.outfile] : null;
    }
    case 'tar': {
      const words = rest.filter(item => !item.dynamic).map(item => item.text);
      const cluster = /^-?[A-Za-z]+$/.test(words[0] ?? '') && !words[0].startsWith('--') ? words[0] : '';
      const has = (letter: string, long: string) => cluster.includes(letter) || words.includes(long)
        || words.some(text => new RegExp('^-[A-Za-z]*' + letter + '[A-Za-z]*$').test(text));
      if (has('x', '--extract') || words.includes('--get')) {
        const at = rest.findIndex(item => item.text === '-C' || item.text === '--directory');
        const inline = rest.find(item => item.text.startsWith('--directory='));
        if (inline) return [{...inline, text: inline.text.slice(12)}];
        return [at < 0 ? {text: '.', dynamic: false} : rest[at + 1] ?? null];
      }
      if (has('c', '--create') || has('r', '--append') || has('u', '--update')) {
        const at = rest.findIndex(item => /^(?:-[A-Za-z]*f|--file)$/.test(item.text) || item === rest[0] && cluster.includes('f'));
        const inline = rest.find(item => item.text.startsWith('--file='));
        if (inline) return [{...inline, text: inline.text.slice(7)}];
        return at < 0 ? [null] : [rest[at + 1] ?? null];
      }
      return null;
    }
    case 'unzip': {
      if (rest.some(item => /^-[A-Za-z]*[lvtZ]$/.test(item.text))) return null;
      const at = rest.findIndex(item => item.text === '-d');
      return [at < 0 ? {text: '.', dynamic: false} : rest[at + 1] ?? null];
    }
    case 'expand-archive': {
      const {named} = powershellArgs(rest);
      return [named.destinationpath ?? {text: '.', dynamic: false}];
    }
    case 'compress-archive': {
      const {named, positional} = powershellArgs(rest);
      return [named.destinationpath ?? positional[1] ?? null];
    }
    case 'set-content': case 'add-content': case 'clear-content': case 'out-file': case 'export-csv': case 'export-clixml': case 'start-transcript': {
      const {named, positional} = powershellArgs(rest);
      return [named.path ?? named.literalpath ?? named.filepath ?? positional[0] ?? null];
    }
    case 'new-item': {
      const {named, positional} = powershellArgs(rest);
      const path = named.path ?? positional[0], leaf = named.name;
      if (!path && !leaf) return [null];
      if (!leaf) return [path!];
      return [{text: join(path?.text ?? '.', leaf.text), dynamic: !!path?.dynamic || leaf.dynamic}];
    }
    case 'remove-item': {
      const {named, positional} = powershellArgs(rest);
      return all(named.path ? [named.path] : named.literalpath ? [named.literalpath] : positional);
    }
    case 'copy-item': {
      const {named, positional} = powershellArgs(rest);
      return [named.destination ?? positional[1] ?? null];
    }
    case 'move-item': {
      const {named, positional} = powershellArgs(rest);
      return [named.path ?? named.literalpath ?? positional[0] ?? null, named.destination ?? positional[1] ?? null];
    }
    case 'rename-item': {
      const {named, positional} = powershellArgs(rest);
      const path = named.path ?? named.literalpath ?? positional[0], next = named.newname ?? positional[1];
      if (!path || !next) return [null];
      return [path, {text: join(path.text, '..', next.text), dynamic: path.dynamic || next.dynamic}];
    }
  }
  return null;
}
// Git Bash and Cygwin spell a Windows drive as `/c/...` or `/cygdrive/c/...`.
export function drivePath(text: string) {
  if (process.platform !== 'win32') return text;
  const match = /^\/(?:cygdrive\/)?([a-z])(\/.*)?$/i.exec(text);
  return match ? match[1].toUpperCase() + ':' + (match[2] ?? '/') : text;
}
// A command another shell or `eval` runs: `cmd /c X`, `bash -c X`, `powershell -Command X`. `undefined`: no
// nested command; `null`: one that cannot be read (`-EncodedCommand`).
export function nestedCommand(words: Word[]): string | null | undefined {
  const head = words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
  const rest = words.slice(1), text = (list: Word[]) => list.map(item => item.text).join(' ');
  if (head === 'cmd') {
    const at = rest.findIndex(item => /^\/[ck]$/i.test(item.text));
    return at < 0 ? undefined : text(rest.slice(at + 1));
  }
  if (head && /^(?:bash|sh|zsh|dash|ksh|ash)$/.test(head)) {
    const at = rest.findIndex(item => /^-[a-z]*c[a-z]*$/.test(item.text));
    return at < 0 ? undefined : rest.slice(at + 1).find(item => !item.text.startsWith('-'))?.text;
  }
  if (head === 'eval') return text(rest);
  if (head === 'powershell' || head === 'pwsh') {
    if (rest.some(item => /^-(?:e|ec|enc\w*)$/i.test(item.text))) return null;
    const at = rest.findIndex(item => /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(item.text));
    return at < 0 ? undefined : text(rest.slice(at + 1));
  }
  return undefined;
}
// Bodies of `$(...)` and backtick substitutions (outside single quotes): commands that run too.
// Claude Code's PowerShell tool runs PowerShell, where a backtick escapes the next character and never runs
// a command: `"a`n" + $h + "`n"` read as bash held the command `n" + $h + "` (ADR-0461). Other shell tools
// keep the bash reading. Set for one hook call by `dialect`.
let powershell = false;
export function dialect<T>(tool: unknown, run: () => T): T {
  const before = powershell;
  powershell = /^powershell$/i.test(String(tool ?? ''));
  try { return run(); } finally { powershell = before; }
}
export function substitutions(command: string) {
  const found: string[] = [];
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (char === "'") { const end = command.indexOf("'", index + 1); if (end < 0) break; index = end; continue; }
    if (char === '$' && command[index + 1] === '(') {
      let depth = 0, at = index + 1;
      for (; at < command.length; at++) { if (command[at] === '(') depth++; else if (command[at] === ')' && --depth === 0) break; }
      found.push(command.slice(index + 2, at)); index = at; continue;
    }
    if (char === '`' && !powershell) {
      const end = command.indexOf('`', index + 1), line = command.indexOf('\n', index + 1);
      if (end > index + 1 && (line < 0 || end < line) && !/^["'nrt0abfv]$/.test(command.slice(index + 1, end))) {
        found.push(command.slice(index + 1, end)); index = end;
      }
    }
  }
  return found;
}
// `node --eval=CODE` and `python -cCODE` as the switch and its code, two words.
const attached = (words: Word[], program: string) => words.flatMap((item, index) => {
  const match = index ? (/^py/.test(program) ? /^(-c)([\s\S]+)$/ : /^(--(?:eval|print))=([\s\S]*)$/).exec(item.text) : null;
  return match ? [{text: match[1], dynamic: false}, {text: match[2], dynamic: item.dynamic}] : [item];
});
// ---- write calls inside program text (inline `-c`/`-e` code, PowerShell .NET calls) ------------------
// String literals are cut out first (`\x01N\x01`), so a call spelled inside a string is data, and an
// argument that is exactly one literal is a placeable path. A literal is dynamic when it interpolates
// (`"$x"`, `` `${x}` ``, `f'...'`).
export function literals(code: string, templates: boolean) {
  const found: Word[] = [];
  let text = '';
  for (let index = 0; index < code.length; index++) {
    const quote = code[index];
    if (quote !== "'" && quote !== '"' && !(templates && quote === '`')) { text += quote; continue; }
    let value = '', at = index + 1;
    for (; at < code.length && code[at] !== quote; at++) {
      if (code[at] === '\\' && (code[at + 1] === quote || code[at + 1] === '\\')) at++;
      value += code[at];
    }
    const formatted = /(?:^|[^\w])[fF][rR]?$|(?:^|[^\w])[rR][fF]$/.test(text);
    found.push({text: value, dynamic: formatted || quote === '`' && value.includes('${') || quote === '"' && value.includes('$')});
    text += '\x01' + (found.length - 1) + '\x01';
    index = at;
  }
  return {text, found};
}
// Arguments of the call whose `(` is at `open`, split at top-level commas.
function callArgs(text: string, open: number) {
  const args: string[] = [];
  let depth = 0, start = open + 1;
  for (let at = open; at < text.length; at++) {
    const char = text[at];
    if (char === '(' || char === '[' || char === '{') depth++;
    else if (char === ')' || char === ']' || char === '}') {
      if (--depth === 0) { args.push(text.slice(start, at)); break; }
    } else if (char === ',' && depth === 1) { args.push(text.slice(start, at)); start = at + 1; }
  }
  return args.map(item => item.trim()).filter((item, index, list) => item || index < list.length - 1);
}
// Which arguments a call writes: indexes, `open` (mode decides), `shell` (runs a command), `self` (the
// receiver, unknown: unresolved). Qualified names where a bare one is common for something else.
type Api = number[] | 'open' | 'shell' | 'self';
const FS = String.raw`(?:(?:fs|fsp|promises|fs\.promises|Deno|os|File|FileUtils)\.)`;
const API: [RegExp, Api][] = [
  [/^(?:(?:io|codecs|File|fs|fsp|promises|builtins)\.)?open(?:Sync)?$/, 'open'],
  [new RegExp(`^${FS}?(?:writeFile|appendFile|writeTextFile|createWriteStream|file_put_contents)(?:Sync)?$|^File\\.(?:write|binwrite)$`), [0]],
  [new RegExp(`^${FS}(?:rm|rm_f|rm_r|rm_rf|rmtree|remove|removedirs|delete|truncate|mkdir_p|makedirs|mkdtemp|touch)(?:Sync)?$`), [0]],
  [/^(?:rm|rmdir|unlink|mkdir|truncate)(?:Sync)?$|^(?:fs|fsp|promises|Deno|os|File|FileUtils)\.(?:rmdir|unlink|mkdir)(?:Sync)?$/, [0]],
  [new RegExp(`^${FS}?(?:rename|renames|replace|mv|move)(?:Sync)?$`), [0, 1]],
  [new RegExp(`^${FS}?(?:copyFile|cp|cp_r|copy|symlink|link|ln|ln_s)(?:Sync)?$`), [1]],
  [/^shutil\.(?:copy|copy2|copyfile|copytree|copymode|copystat)$/, [1]], [/^shutil\.move$/, [0, 1]], [/^shutil\.rmtree$/, [0]],
  [/^(?:os\.(?:system|popen)|subprocess\.\w+|(?:child_process|cp|childProcess)\.\w+|exec(?:Sync|File|FileSync)?|spawn(?:Sync)?|system|popen|Deno\.Command)$/, 'shell'],
  [/^\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Copy|Replace)\w*$/i, [1]],
  [/^\[(?:System\.)?IO\.(?:File|Directory)\]::Move\w*$/i, [0, 1]],
  [/^\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Write|Append|Create|Delete|Set|Encrypt|Decrypt)\w*$/i, [0]],
  [/^(?:\[(?:System\.)?IO\.StreamWriter\]::new|(?:System\.)?IO\.StreamWriter)$/i, [0]],
];
// Methods on an object: a .NET save/copy writes its argument; a pathlib method writes its receiver.
const METHOD: [RegExp, Api][] = [[/^(?:Save|SaveAs|CopyTo|MoveTo)$/, [0]], [/^(?:Delete|CreateText|AppendText)$/, 'self'],
  [/^(?:write_text|write_bytes|touch|mkdir|unlink|rmdir|symlink_to|hardlink_to)$/, 'self']];
const PATH_RECEIVER = /\bPath\s*\(\s*\x01(\d+)\x01\s*\)\s*\.\s*$/;
// `argv`: the words after the code on the command line (`python - a.md <<EOF`, `node -e "..." a.md`), which
// `sys.argv[1]` / `process.argv[1]` name; a test file passed so was refused as configuration (ADR-0461).
function codeWrites(code: string, templates: boolean, place: (item: Word | null) => void, run: (command: string) => void, argv?: Word[]) {
  const {text, found} = literals(code, templates);
  const literal = (arg: string | undefined) => {
    const match = /^(?:\w+\s*=\s*)?\x01(\d+)\x01$/.exec(arg ?? '');
    return match ? found[Number(match[1])] : null;
  };
  // undefined: no argv expression; null: one the line does not supply.
  const fromArgv = (expression: string) => {
    const index = /^(?:sys|process)\.argv\s*\[\s*(\d+)\s*\]$/.exec(expression.trim())?.[1];
    return index === undefined || !argv ? undefined : argv[Number(index) - 1] ?? null;
  };
  // A path given as a plain variable (`open(p, 'w')`, `WriteAllText($f, ...)`) stays a dynamic word with
  // its name, so the configuration gate can read the line's assignment of it; a name the code assigns once
  // from argv is that argument.
  const target = (arg: string | undefined) => {
    const direct = fromArgv(arg ?? '');
    if (direct !== undefined) return direct;
    const name = /^(?:\w+\s*=\s*)?(\$?[A-Za-z_]\w*)$/.exec(arg?.trim() ?? '')?.[1];
    if (name && argv) {
      const assigned = [...text.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*=(?!=)\\s*([^;\\n]*)`, 'g'))];
      const value = assigned.length === 1 ? fromArgv(assigned[0][1]) : undefined;
      if (value !== undefined) return value;
    }
    return literal(arg) ?? (name ? {text: name, dynamic: true} : null);
  };
  // A function's parameter (`def edit(p, pairs): open(p, 'w')`) holds what its calls pass: literal
  // arguments at every direct call are the paths written (a test file was refused as configuration because
  // the replaced text named `.orkestra/state`). A name two functions take, a call passing anything else, or
  // no direct call keeps the name.
  const params = new Map<string, {fn: string; index: number} | null>();
  for (const match of text.matchAll(/\b(?:def|function)\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/g))
    (match[2] ?? match[4] ?? match[5]).split(',').forEach((item, index) => {
      const name = /^\s*([A-Za-z_$][\w$]*)/.exec(item)?.[1];
      if (name) params.set(name, params.has(name) ? null : {fn: match[1] ?? match[3], index});
    });
  // A loop name over an argv slice (`for p in sys.argv[1:]:`) is each of those words; a name the code
  // also assigns or loops over twice keeps the name.
  const loops = new Map<string, Word[] | null>();
  if (argv) for (const match of text.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\s+sys\.argv\s*\[\s*(\d+)\s*:\s*\]\s*:/g))
    loops.set(match[1], loops.has(match[1]) || new RegExp(`(?<![\\w.])${match[1]}\\s*=(?!=)`).test(text) ? null : argv.slice(Math.max(0, Number(match[2]) - 1)));
  const put = (arg: string | undefined) => {
    const each = loops.get(/^\s*([A-Za-z_]\w*)\s*$/.exec(arg ?? '')?.[1] ?? '');
    if (each) { for (const item of each) place(item); return; }
    const word = target(arg), param = word?.dynamic ? params.get(word.text) : undefined;
    const calls = param ? [...text.matchAll(new RegExp(`(?<![\\w$.])${param.fn.replace(/\$/g, '\\$')}\\s*\\(`, 'g'))]
      .filter(call => !/\b(?:def|function)\s+$/.test(text.slice(0, call.index))) : [];
    const values = calls.map(call => literal(callArgs(text, call.index + call[0].length - 1)[param!.index]));
    if (!calls.length || values.some(value => !value)) place(word);
    else for (const value of values) place(value);
  };
  const words = (arg: string | undefined) => {
    const list =/^\[([^\]]*)\]$/.exec(arg ?? '')?.[1].split(',').map(item => literal(item.trim()));
    return list && list.length && list.every(item => item && !item.dynamic) ? list.map(item => "'" + item!.text.replaceAll("'", "'\\''") + "'") : null;
  };
  for (const match of text.matchAll(/(\[[\w.]+\]::\w+|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g)) {
    const name = match[1], before = text.slice(0, match.index), args = callArgs(text, match.index + match[0].length - 1);
    // A call on an expression (`x).name(`, `'a'.name(`) is a method unless the receiver is `require('fs')`;
    // a dotted name that is no known module call (`p.mkdir(`, `$xml.Save(`) is a method too.
    const onValue = /[)\]\x01]\s*\.\s*$/.test(before) && !/\brequire\s*\(\s*\x01\d+\x01\s*\)\s*(?:\.\s*promises\s*)?\.\s*$/.test(before);
    let api = onValue ? undefined : API.find(([pattern]) => pattern.test(name))?.[1];
    if (!api && (onValue || name.includes('.'))) {
      const leaf = name.split('.').at(-1)!, receiver = onValue ? PATH_RECEIVER.exec(before)?.[1] : undefined;
      api = receiver !== undefined && /^(?:rename|replace)$/.test(leaf) ? [0] : METHOD.find(([pattern]) => pattern.test(leaf))?.[1];
      if (api === 'self') { place(receiver === undefined ? null : found[Number(receiver)]); continue; }
      if (api && receiver !== undefined) place(found[Number(receiver)]);
    }
    if (!api || Array.isArray(api) && !args.length) continue;
    if (api === 'shell') {
      const command = literal(args[0]);
      const list = words(args[0]) ?? (command && !command.dynamic && words(args[1]) ? ["'" + command.text + "'", ...words(args[1])!] : null);
      if (list) run(list.join(' '));
      else if (command && !command.dynamic) run(command.text);
      else place(null);
      continue;
    }
    if (api === 'open') {
      // Only a path and Python keywords other than `mode` (`errors='replace'`): a read (ADR-0573).
      if (args.slice(1).every(arg => /^(?:buffering|encoding|errors|newline|closefd|opener)\s*=(?!=)/.test(arg)) && !/^mode\s*=/.test(args[0] ?? '')) continue;
      // Python/Ruby/Node `open(path, mode)`, Perl `open(FH, '>', path)` and `open(FH, '>path')`.
      const mode = literal(args.find((arg, index) => index === 1 || /^mode\s*=/.test(arg)) && (args.find(arg => /^mode\s*=/.test(arg)) ?? args[1]));
      if (args.length >= 3 && mode && /^\+?[<>]/.test(mode.text)) { if (/[>+]/.test(mode.text)) put(args[2]); continue; }
      const inline = mode && /^\s*(\+?>{1,2}|\+<)\s*(.+)$/.exec(mode.text);
      if (inline) { place({text: inline[2], dynamic: mode!.dynamic}); continue; }
      if (!mode || mode.dynamic) { place(null); continue; }
      if (/[wax+]/.test(mode.text)) put(args[0]);
      continue;
    }
    for (const index of api) put(args[index]);
  }
}
// Interpreters and the switch that hands them inline code; a shell or interpreter without a program
// argument reads its program from stdin (a heredoc body here).
const INTERPRETER = /^(?:python[\d.]*|py|pypy\d*|node|bun|deno|ruby|perl|php)$/;
const CODE_SWITCH = /^(?:-c|-e|-E|-p|-r|--eval|--print|eval)$/;
export const SHELLS = /^(?:bash|sh|zsh|dash|ksh|ash|pwsh|powershell)$/;
const MAX_SCRIPT = 64 * 1024, MAX_DEPTH = 3;
// Commands whose output is text the shell itself produced (ADR-0384): `sed -i`, `perl -i`, `tee`,
// PowerShell content writers. A copy, move or delete keeps the bytes and is no authored write.
const AUTHORS = /^(?:sed|perl|ruby|tee|tee-object|set-content|add-content|ac|out-file)$/;
function author(words: Word[]) {
  const head = words.find(item => item.dynamic || !(PREFIX.has(item.text.toLowerCase()) || /^\w+=/.test(item.text) || /^-/.test(item.text) || /^\d+[smhd]?$/.test(item.text)));
  return !!head && !head.dynamic && AUTHORS.test(head.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, ''));
}
// `authored` collects targets whose content the command line writes itself: redirections, heredocs,
// inline interpreter code and the AUTHORS commands (placed paths; a dynamic one as its text).
export function shellTargets(command: string, cwd: string, start: string | null = cwd, depth = 0, authored?: string[]): Candidate | null {
  let directory: string | null = start, write = false, unresolved = false;
  let stack: (string | null)[] = [];
  const frames: {directory: string | null; stack: (string | null)[]}[] = [];
  const targets: string[] = [], open: Candidate['open'] = [];
  const merge = (inner: Candidate | null) => {
    if (!inner) return;
    write = true; unresolved ||= inner.unresolved; targets.push(...inner.targets); open.push(...inner.open);
  };
  const nest = (text: string) => depth < MAX_DEPTH ? merge(shellTargets(text, cwd, directory, depth + 1, authored)) : place(null);
  const own = (item: Word | null) => {
    place(item);
    if (!authored || !item || !item.text || NULL_DEVICE.test(item.text)) return;
    const text = drivePath(item.text);
    authored.push(item.dynamic || (!isAbsolute(text) && directory === null) ? item.text : resolve(directory ?? cwd, text));
  };
  // A script the shell runs or sources is read like the command line; one that cannot be read is unresolved.
  // A PowerShell script's named parameters hold the caller's arguments: `& s.ps1 -path "$d\o.yaml"` writes
  // there, not to the default its `param()` names (the scratch copy was refused as configuration, ADR-0461).
  const script = (file: Word | undefined, args: Word[] = []) => {
    if (!file || file.dynamic || directory === null && !isAbsolute(drivePath(file.text))) { place(null); return; }
    let text: string;
    try {
      const path = resolve(directory ?? cwd, drivePath(file.text));
      if (statSync(path).size > MAX_SCRIPT) { place(null); return; }
      text = readFileSync(path, 'utf8');
    } catch { place(null); return; }
    const given = new Map<string, string>();
    if (/\.ps1$/i.test(file.text)) {
      for (let index = 0; index + 1 < args.length; index++)
        if (!args[index].dynamic && /^-[A-Za-z_]\w*$/.test(args[index].text) && !/^-/.test(args[index + 1].text))
          given.set(args[index].text.slice(1).toLowerCase(), args[++index].text);
      // A parameter the caller leaves out holds its default: `$path = (Join-Path $env:USERPROFILE '.orkestra\config\x.yaml')`.
      for (const match of text.matchAll(/\$([A-Za-z_]\w*)\s*=\s*\(?\s*Join-Path\s+(\$[\w:]+|'[^']*'|"[^"$]*")\s+('[^']*'|"[^"$]*")/gi))
        if (!given.has(match[1].toLowerCase())) given.set(match[1].toLowerCase(), match[2].replace(/^['"]|['"]$/g, '') + '\\' + match[3].slice(1, -1));
    }
    if (!given.size || depth >= MAX_DEPTH) { nest(text); return; }
    const inner = shellTargets(text, cwd, directory, depth + 1, authored);
    if (!inner) return;
    const values = bindings(text);
    for (const [name, value] of given) values.set(name, value);
    // Names the script binds are replaced; any other stays for the caller's line to resolve.
    const bind = (item: string, round = 0): string => round > 4 ? item : item.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (whole, name: string) => {
      const value = values.get(name.toLowerCase());
      return typeof value === 'string' ? bind(value, round + 1) : whole;
    });
    merge({...inner, open: inner.open.map(item => ({...item, text: item.text === null ? null : bind(item.text)}))});
  };
  const moved = (words: Word[]) => {
    const {named, positional} = powershellArgs(words.filter(item => !/^\/d$/i.test(item.text)));
    const found = named.path ?? named.literalpath ?? positional[0];
    // `cd ~/x` and `cd "$HOME/x"` are the home folder, unless the line assigns HOME: left unknown, every relative write
    // after them was read as configuration once the line named it (25.12.2026).
    const home = found && !/\bHOME=/.test(command) && /^(?:~|\$HOME|\$\{HOME\})(?=[\\/]|$)([^$`]*)$/.exec(found.text);
    const to = found && (home ? {text: homedir() + home[1], dynamic: false} : {...found, text: drivePath(found.text)});
    return !to || to.dynamic || to.text === '-' || to.text.startsWith('~') || /^[+-]\d+$/.test(to.text) || directory === null && !isAbsolute(to.text)
      ? null : resolve(directory ?? cwd, to.text);
  };
  // `git apply` / `git am` write what the patch names; a patch that cannot be read cannot be placed.
  const applied = (args: Word[]) => {
    if (args.some(item => /^(?:--check|--stat|--numstat|--summary|--cached|--index-only)$/.test(item.text))) return;
    const files = args.filter(item => item.dynamic || !item.text.startsWith('-'));
    if (!files.length) { place(null); return; }
    for (const file of files) {
      if (file.dynamic || directory === null && !isAbsolute(file.text)) { place(null); continue; }
      let text: string;
      try { text = readFileSync(resolve(directory ?? cwd, drivePath(file.text)), 'utf8'); } catch { place(null); continue; }
      const named = patchTargets(text);
      if (!named.length) place(null);
      for (const item of named) place({text: item, dynamic: false});
    }
  };
  const place = (item: Word | null) => {
    // Output thrown away is no write, so it is no candidate either (an empty scope too).
    if (item && !item.dynamic && NULL_DEVICE.test(item.text)) return;
    write = true;
    if (!item || item.dynamic || !item.text || item.text.startsWith('~')) { unresolved = true; open.push({text: item?.text || null, directory}); return; }
    const text = drivePath(item.text);
    if (!isAbsolute(text) && directory === null) { unresolved = true; open.push({text, directory}); return; }
    targets.push(resolve(directory ?? cwd, text));
  };
  for (const inner of substitutions(command)) nest(inner);
  // .NET and object calls outside string literals (`[IO.File]::WriteAllText('a', ...)`, `$xml.Save('a')`).
  const bodies: string[] = [], text = withoutBodies(command, bodies);
  if (text.includes('(')) codeWrites(text, false, place, nest);
  const list = segments(text);
  for (const segment of list) {
    if (segment.group === '(') { frames.push({directory, stack: [...stack]}); continue; }
    if (segment.group === ')') { const frame = frames.pop(); if (frame) ({directory, stack} = frame); continue; }
    // xargs keeps its own words: writerTargets reads its input as unknown targets.
    const start = commandStart(segment.words), head = (start.fed ? segment.words : start.words)[0]?.text.toLowerCase();
    const program = head?.replace(/^.*[\\/]/, '').replace(/\.exe$/, '') ?? '';
    const words = start.fed ? segment.words : INTERPRETER.test(program) ? attached(start.words, program) : start.words;
    // Only switches after the program: it reads its program from stdin.
    const fromStdin = () => readsStdin(words);
    if (head === 'cd' || head === 'chdir' || head === 'set-location' || head === 'sl') directory = moved(words.slice(1));
    else if (head === 'pushd' || head === 'push-location') {
      if (words.length > 1) { stack.push(directory); directory = moved(words.slice(1)); }
      else if (stack.length) { const top = stack.pop()!; stack.push(directory); directory = top; }
    } else if (head === 'popd' || head === 'pop-location') { if (stack.length) directory = stack.pop()!; }
    else if (head === 'source' || head === '.') script(words[1]);
    else if (head && /\.(?:sh|ps1)$/.test(head) && !words[0].dynamic) script(words[0], words.slice(1));
    else if (INTERPRETER.test(program)) {
      const flag = ({python: /^-c$/, py: /^-c$/, pypy: /^-c$/, node: /^(?:-e|-p|--eval|--print)$/, bun: /^(?:-e|-p|--eval|--print)$/,
        deno: /^eval$/, ruby: /^-e$/, perl: /^-[A-Za-z]*[eE]$/, php: /^-r$/} as Record<string, RegExp>)[program.replace(/[\d.]+$/, '')];
      const at = flag ? words.findIndex((item, index) => index > 0 && !item.dynamic && flag.test(item.text)) : -1;
      const templates = /^(?:node|bun|deno)$/.test(program);
      if (at > 0) {
        // Code whose only shell expansions sit inside its string literals (`open('$f')`) is read; a path holding one stays a
        // dynamic word the configuration gate reads through the line's bindings (ADR-0456). A command
        // substitution or a backtick leaves the code unknown.
        const code = words[at + 1];
        if (!code || code.dynamic && (/\$\(/.test(code.text) || command.includes('`') || literals(code.text, templates).text.includes('$'))) place(null);
        else codeWrites(code.text, templates, code.dynamic ? item => own(item?.text.includes('$') ? {...item, dynamic: true} : item) : own, nest, words.slice(at + 2));
      } else if (fromStdin()) {
        // Code from a pipe or file with no body on the line to read cannot be placed (`echo "..." | python -`).
        if (segment.piped && !bodies.length) place(null);
        // Python's `sys.argv[1]` is the first word after `-`; Node's stdin argv is left unread.
        const dash = words.findIndex((item, index) => index > 0 && !item.dynamic && item.text === '-');
        const argv = templates ? undefined : dash > 0 ? words.slice(dash + 1) : [];
        for (const body of stdinBodies(list, segment, bodies)) codeWrites(body, templates, own, nest, argv);
      }
      for (const item of writerTargets(words) ?? []) (author(words) ? own : place)(item);
    } else {
      const nested = nestedCommand(words);
      if (nested === null) { write = true; unresolved = true; open.push({text: null, directory}); }
      else if (nested !== undefined) nest(nested);
      else if (SHELLS.test(program)) {
        const file = /^(?:pwsh|powershell)$/.test(program)
          ? words[words.findIndex(item => /^-f(?:ile)?$/i.test(item.text)) + 1]
          : words.slice(1).find(item => item.dynamic || !item.text.startsWith('-'));
        if (file && file !== words[0]) script(file);
        else if (fromStdin()) {
          if (segment.piped && !bodies.length) place(null);
          for (const body of stdinBodies(list, segment, bodies)) nest(body);
        }
      }
      else if (head === 'git' && /^(?:apply|am)$/i.test(words[1]?.text ?? '')) applied(words.slice(2));
      else for (const item of writerTargets(words) ?? []) (author(words) ? own : place)(item);
    }
    for (const item of segment.redirects) own(item);
  }
  return write ? {targets: [...new Set(targets)], unresolved, open} : null;
}
// A shell or interpreter reads its program from stdin when no program argument follows its switches, or
// when that argument is `-` (`python - <path> <<EOF` hands the body its arguments; the body went unread).
export function readsStdin(words: Word[]) {
  const first = words.slice(1).find(item => item.dynamic || !item.text.startsWith('-') || item.text === '-');
  return !first || !first.dynamic && first.text === '-';
}
// Interpreter code that starts no process, loads no module at run time and evaluates no text cannot run the
// CLI: `credential show` or `settings-set` in its string literals is data it writes (`python - <<'EOF'`
// editing cli.mts was refused twice as a credential read, ADR-0461). Triple-quoted strings are cut first,
// so a quote inside one cannot end it early.
// A name built from strings reaches a runner too (`getattr(os, 'sys'+'tem')`, `process.getBuiltinModule(...)`,
// `(()=>{}).constructor`), so reflection, module tables and any Python import outside SAFE_MODULES count;
// so does a pipe open (`open(F, "|cmd")`); Python's `open` starts nothing. `os` is safe by itself: each of its
// functions that starts a process is named in RUNNER.
const RUNNER = /\b(?:subprocess|child_process|execa|pty|commands|system|popen|\w*spawn\w*|\w*exec\w*|eval|compile|Function|require|__import__|importlib|runpy|Deno|Bun|shell_exec|passthru|proc_open|pcntl_\w+|qx|Process|Start-Process|Invoke-Expression|iex|Invoke-Command|startfile|getattr|setattr|__builtins__|builtins|globals|locals|vars|__dict__|__getattribute__|__class__|__subclasses__|breakpoint|modules|constructor|globalThis|module|Reflect|Kernel|send|public_send|Open3|ctypes)\b|\bglobal\s*[.[]|\bprocess\s*(?:\[|\.\s*(?!(?:argv|env|stdout|stderr|exit|exitCode|cwd|platform)\b)\w)|%x|\bimport\s*\(|\bimport\b[^\n;]*\bfrom\s*\x01|^\s*import\s*\x01|[`$]/m;
const SAFE_MODULES = /^(?:re|json|os|sys|pathlib|textwrap|difflib|collections|itertools|functools|datetime|time|math|string|glob|fnmatch|codecs|io|unicodedata|hashlib|base64|typing|dataclasses|enum|statistics|random|copy|pprint|csv)$/;
const inert = (code: string, python: boolean) => {
  // One pass from the left, so a triple quote inside a string or a comment opens nothing.
  const text = literals(python ? code.replace(/("""|''')[\s\S]*?\1|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|#[^\n]*/g,
    (all, triple) => triple ? "''" : all.startsWith('#') ? '' : all) : code, false).text;
  if (RUNNER.test(text) || !python && /\bopen\b/.test(code) && /["']\s*\||\|\s*["']/.test(code)) return false;
  for (const match of text.matchAll(/(?:^|[;\n])\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+(?:\s*,\s*[\w.]+)*))/g))
    if ((match[1] ?? match[2]).split(',').some(name => !SAFE_MODULES.test(name.trim().split('.')[0]))) return false;
  return true;
};
// Commands a shell line runs, as word lists: separators, wrappers (`sudo`, `env`, `VAR=x`), nested
// shells (`bash -c`, `pwsh -Command`, `cmd /c`), substitutions and heredoc bodies a shell reads. The
// arguments of any other program are data. Inline interpreter code, an encoded PowerShell command and
// text past the nesting limit cannot be split into commands; they come back whole in `code` and the
// caller reads them conservatively.
// `live`: `code` without the interpreter programs that can start no process; a gate that looks for a command
// reads this one, a gate that looks for a file the code opens reads `code` (ADR-0595).
type Invoked = {runs: Word[][]; code: string[]; live: string[]};
export function invoked(command: string, depth = 0): Invoked {
  const runs: Word[][] = [], code: string[] = [], live: string[] = [];
  if (depth > MAX_DEPTH) return {runs, code: [command], live: [command]};
  const merge = (inner: Invoked) => {
    runs.push(...inner.runs); code.push(...inner.code); live.push(...inner.live);
  };
  // A quoted heredoc body is text: a backticked command in a note it writes runs nothing (ADR-0454).
  const bodies: string[] = [], expanding: string[] = [], text = withoutBodies(command, bodies, expanding);
  for (const inner of substitutions([text, ...expanding].join('\n'))) merge(invoked(inner, depth + 1));
  const list = segments(text);
  for (const segment of list) {
    if (segment.group) continue;
    const own = stdinBodies(list, segment, bodies);
    const start = commandStart(segment.words);
    let words = start.fed ? segment.words : start.words;
    if (!words.length) continue;
    // The words xargs adds are unknown: one dynamic word stands for them.
    if (start.fed && start.words.length) runs.push([...start.words, {text: '', dynamic: true}]);
    const nested = nestedCommand(words);
    if (nested === null) {
      // `-EncodedCommand` is Base64 of UTF-16LE text: read it as the command it is.
      const at = words.findIndex(item => /^-(?:e|ec|enc\w*)$/i.test(item.text));
      const encoded = words[at + 1];
      if (encoded && !encoded.dynamic && /^[A-Za-z0-9+/=]+$/.test(encoded.text))
        merge(invoked(Buffer.from(encoded.text, 'base64').toString('utf16le'), depth + 1));
      else for (const list of [code, live]) list.push(words.map(w => w.text).join(' '));
      continue;
    }
    if (nested !== undefined) { merge(invoked(nested, depth + 1)); continue; }
    const program = words[0].text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    const fromStdin = readsStdin(words);
    // A program fed through a pipe or a file with no body on the line is unknown: the line is its code.
    const unread = fromStdin && segment.piped && !bodies.length && (SHELLS.test(program) || INTERPRETER.test(program));
    if (unread) { code.push(text); live.push(text); }
    if (SHELLS.test(program) && fromStdin) { for (const body of own) merge(invoked(body, depth + 1)); continue; }
    if (INTERPRETER.test(program)) {
      words = attached(words, program);
      const inline = words.findIndex((item, index) => index > 0 && CODE_SWITCH.test(item.text));
      const source = inline > 0 ? [words.slice(inline + 1).map(w => w.text).join(' ')] : fromStdin ? own : [];
      code.push(...source); live.push(...source.filter(item => !inert(item, /^py/.test(program))));
    }
    runs.push(words);
  }
  return {runs, code, live};
}
// ADR-0473: the files a shell line prints whole: a reader (`cat`, `type`, `Get-Content`, `more`, `bat`) whose
// output is not piped on to another command and that takes no line count (`-n`, `-TotalCount`, `-Head`, `-Tail`).
const READERS = /^(?:cat|type|gc|get-content|more|bat|less)$/;
const COUNTED = /^-(?:n\d*|totalcount|head|tail|first|last)$/i;
export function shellReads(command: string, cwd: string): string[] {
  const list = segments(withoutBodies(command));
  const found: string[] = [], frames: (string | null)[] = [];
  let directory: string | null = cwd;
  list.forEach((segment, index) => {
    if (segment.group === '(') { frames.push(directory); return; }
    if (segment.group === ')') { directory = frames.pop() ?? directory; return; }
    const words = commandStart(segment.words).words;
    const program = words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    if (/^(?:cd|chdir|set-location|sl|pushd|push-location)$/.test(program ?? '')) {
      const place = words[1] && placePath(words[1]);
      directory = place && directory !== null ? resolve(directory, place) : null;
      return;
    }
    if (!program || !READERS.test(program) || list[index + 1]?.piped || segment.redirects.some(item => item && !NULL_DEVICE.test(item.text)) || words.some(word => COUNTED.test(word.text))) return;
    for (const word of words.slice(1)) {
      const text = word.text.replace(/^-(?:path|literalpath):/i, '');
      if (word.dynamic || !text || text.startsWith('-') || directory === null && !isAbsolute(text)) continue;
      // The shell opens `src/{a,b}.ts` and `src/*.ts` itself: the files they name are the ones printed.
      const base = directory ?? cwd;
      if (/[*?{]/.test(text)) found.push(...globSync(text, {cwd: base}).map(path => resolve(base, path)));
      else found.push(resolve(base, text));
    }
  });
  return found;
}
// A folder argument as a path: a leading `~`, `$HOME` or `$env:USERPROFILE` is the home folder (a push
// from another project's chat to ~/Mert took the session folder's rule, 16.12.2026); any other variable is unknown.
const HOME_PREFIX = /^(?:~|\$HOME|\$\{HOME\}|\$env:(?:USERPROFILE|HOME))(?=[\\/]|$)/i;
export function placePath(word: Word) {
  const text = word.text.replace(HOME_PREFIX, () => homedir());
  return /[$`]/.test(text) || word.dynamic && text === word.text ? null : drivePath(text);
}
export function patchTargets(patch: string) {
  const found: string[] = [];
  // Codex headers; a unified diff's `---`/`+++` pair (a lone `--- ` line is a removed `-- ` line);
  // git's rename lines.
  for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$|^\*\*\* Move to:\s*(.+?)\s*$|^--- (?:a\/)?(.+?)\s*\r?\n\+\+\+ (?:b\/)?(.+?)\s*$|^rename (?:from|to) (.+?)\s*$/gm)) {
    for (const file of [match[1], match[2], match[3], match[4], match[5]])
      if (file && file !== '/dev/null') found.push(file);
  }
  return [...new Set(found)];
}

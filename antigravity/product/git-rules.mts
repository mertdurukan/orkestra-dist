// Git, GitHub and other external operations on a command line or an MCP call: force push, push branches,
// `gh` calls, attribution.
import {readFileSync, realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {branchMatches} from './policy.mts';
import {aiBranch, attribution} from './ai-izi.mts';
import {type Bag, type HookEvent, pick, reader} from './hook-event.mts';
import {type Word, commandStart, invoked, placePath, powershellArgs, segments, substitutions,
  withoutBodies} from './shell-lines.mts';

// A force push rewrites remote history. Only a push the line runs counts, as in `externalAction`:
// a commit message or a grep pattern that mentions one is data (27.11.2026). Inline code and a
// dynamic program name cannot be split into words, so their text is read whole (the safe side).
const FORCE_TEXT = /\bgit\b.*(?<![\w.\/-])push\b(?!-).*(?:\s--force(?:-with-lease)?\b|\s-[a-z]*f[a-z]*\b|\s\+\S)/i;
const FORCE_WORD = /^(?:--force(?:-with-lease(?:=.*)?|-if-includes)?|-[a-zA-Z]*f[a-zA-Z]*|\+.+)$/;
export function forcePush(command: string | undefined) {
  if (!command) return false;
  const {runs, live} = invoked(command);
  // Global options before the subcommand (`git -C $r push`) are no push options (ADR-0454; 6 refused).
  return runs.some(words => gitSubcommand(words) === 'push'
      ? words.slice(gitIndex(words)! + 1).some(word => word.dynamic || FORCE_WORD.test(word.text))
      : !!words[0]?.dynamic && FORCE_TEXT.test(words.map(w => w.text).join(' ')))
    || runs.some(words => { const api = ghRefWrite(words); return typeof api === 'object' && api.force; })
    || live.some(text => FORCE_TEXT.test(text));
}
function sqlAction(sql: string): string | null {
  if (/\b(?:grant|revoke)\b|\b(?:create|alter|drop)\s+(?:role|user)\b/i.test(sql)) return 'manage_roles';
  if (/\b(?:create|alter|drop|truncate)\s+(?:or\s+replace\s+)?(?:(?:global|local|temp|temporary|unlogged|unique|materialized|recursive)\s+)*(?:table|schema|index|view|database|function|procedure|trigger|sequence)\b/i.test(sql)) return 'ddl';
  // TRUNCATE without TABLE and LOCK take ACCESS EXCLUSIVE-class locks that stall every reader (ADR-0389).
  if (/\btruncate\s+(?:only\s+)?[\w."]+|\block\s+(?:table\b|[\w."]+\s+in\s+[a-z ]+\bmode\b)/i.test(sql)) return 'ddl';
  if (/\binsert\s+into\b/i.test(sql)) return 'create';
  if (/\bupdate\s+(?:only\s+)?[\w."]+(?:\s+(?:as\s+)?\w+)?\s+set\b/i.test(sql)) return 'update';
  if (/\bdelete\s+from\b/i.test(sql)) return 'delete';
  return null;
}
// Rovo tools that only read but carry no read verb (discover, executeRead, user info).
const ATLASSIAN_READ = /^(?:discover|executeread|atlassianuserinfo|getaccessibleatlassianresources|search|fetch|lookupjiraaccountid)$/i;
// External operation → profile action rule (`v11/policy.mts` ACTIONS).
export function externalAction(event: HookEvent): {service: string; action: string} | null {
  if (event.tool === 'shell' && event.command) {
    const command = event.command;
    // Only a command the line runs counts; `grep "git push"` or `echo gh pr merge` is data (27.11.2026).
    const {runs, live} = invoked(command);
    const named = (pattern: RegExp) => runs.some(words => words[0]?.dynamic && pattern.test(words.map(w => w.text).join(' ')))
      || live.some(text => pattern.test(text));
    if (runs.some(words => gitSubcommand(words) === 'push' || ghRefWrite(words)) || named(/\bgit\b.*(?<![\w.\/-])push\b(?!-)/i)) return {service:'github', action:'push'};
    const listed = runs.map(ghPr).find(Boolean) ?? /\bgh\b.*\bpr\s+(create|edit|comment|close|merge)\b/i.exec(live.join('\n'))?.[1]?.toLowerCase();
    if (listed) return {service:'github', action:'pr_' + listed};
    // `psql` in text the line only writes or searches is data (ADR-0595).
    if ([...live, ...runs.map(words => words.map(w => w.text).join(' '))].some(text => /\bpsql\b/i.test(text))) { const action = sqlAction(command); if (action) return {service:'postgresql', action}; }
    return null;
  }
  if (event.tool !== 'mcp') return null;
  const name = event.name.toLowerCase();
  const jira = (text: string) => {
    if (/comment/.test(text)) return {service:'jira', action:'issue_comment'};
    if (/transition/.test(text)) return {service:'jira', action:'issue_transition'};
    if (/create/.test(text)) return {service:'jira', action:'issue_create'};
    if (/edit|update/.test(text)) return {service:'jira', action:'issue_edit'};
    return null;
  };
  // Atlassian Rovo MCP v2 runs discovered operations through executeWrite/executeDestructive; the
  // operation is an argument, not the tool name. A Jira operation takes its Jira rule; anything else
  // (Confluence, unknown, destructive) has no profile rule and is denied (fail-closed).
  const leaf = name.split(/__|:/).at(-1) ?? name;
  if (/^execute(write|destructive)$/.test(leaf) && /atlassian|rovo|jira|confluence/.test(name)) {
    const operation = String(pick(event.args, ['name']) ?? '').toLowerCase();
    if (leaf === 'executedestructive') return {service:'atlassian', action:'destructive:' + operation};
    return (/jira|issue|worklog/.test(operation) ? jira(operation) : null) ?? {service:'atlassian', action:'write:' + operation};
  }
  // A service's MCP tool that is neither a known rule nor a reader is a write without a profile rule:
  // denied (fail-closed). Live run 27.11.2026: Rovo `createConfluenceContent`, `addWorklogToJiraIssue`
  // and GitHub `create_issue`, `create_branch` passed unclassified before.
  // The reader test needs the tool name's own case (`getJiraIssue`: a verb, then a capital).
  const tool = event.name.split(/__|:/).at(-1) ?? event.name;
  const unknownWrite = (service: string) => reader(tool) || ATLASSIAN_READ.test(leaf) ? null : {service, action:'write:' + leaf};
  if (/jira/.test(name)) return reader(tool) ? null : jira(name) ?? unknownWrite('jira');
  if (/github|pull_request|pullrequest/.test(name)) {
    if (reader(tool)) return null;
    if (/merge/.test(name)) return {service:'github', action:'pr_merge'};
    if (/comment|review/.test(name)) return {service:'github', action:'pr_comment'};
    if (/create_pull_request|createpullrequest/.test(name)) return {service:'github', action:'pr_create'};
    if (/update_pull_request|updatepullrequest/.test(name)) return {service:'github', action:'pr_edit'};
    if (/push_files|create_or_update_file|delete_file/.test(name)) return {service:'github', action:'push'};
    return unknownWrite('github');
  }
  if (/atlassian|rovo|confluence/.test(name)) return unknownWrite('atlassian');
  const sql = pick(event.args, ['sql','query','statement']);
  if (sql && /sql|postgres|pg/.test(name)) { const action = sqlAction(sql); if (action) return {service:'postgresql', action}; }
  return null;
}
// `git [-C dir] [-c key=value] [--git-dir=..] push ...` → 'push'.
export function gitIndex(words: Word[]) {
  if (words[0]?.dynamic || words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '') !== 'git') return undefined;
  let index = 1;
  while (words[index] && words[index].text.startsWith('-')) {
    index += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/.test(words[index].text) ? 2 : 1;
  }
  return index;
}
function gitSubcommand(words: Word[]) {
  const index = gitIndex(words);
  return index === undefined ? undefined : words[index]?.text.toLowerCase();
}
// Branches a push updates, read from the line: `git push [remote] [refspec...]` with `-u`, `src:dst`,
// `HEAD:dst`, `refs/heads/dst`; no refspec (or `HEAD`) is the current branch, asked from git with the
// line's own global options (`-C dir`). null when any target cannot be told: a dynamic word, inline
// code, `--all`/`--mirror`/`--tags`, a non-branch ref, a detached HEAD (fail-closed). A delete (`-d X`,
// `--delete X`, `:X`) targets X, so the profile's branch patterns decide it like any push (ADR-0556).
const PUSH_VALUE = /^(?:-o|--push-option|--repo|--receive-pack|--exec)$/;
const PUSH_MANY = /^(?:--all|--branches|--mirror|--tags|--follow-tags|--prune)$/;
const PUSH_DELETE = /^(?:--delete|-[a-zA-Z]*d[a-zA-Z]*)$/;
const BRANCH = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;
export function pushBranches(command: string, cwd: string, deleted = new Set<string>()): string[] | null {
  const {runs, live} = invoked(command);
  if (live.some(text => /\bgit\b.*(?<![\w.\/-])push\b(?!-)/i.test(text))) return null;
  // The current branch is the one of the folder the push runs in (after the line's own `cd`).
  const places = pushPlaces(command, cwd);
  let nth = 0;
  const found: string[] = [];
  for (const words of runs) {
    if (words[0]?.dynamic && /\bgit\b.*(?<![\w.\/-])push\b(?!-)/i.test(words.map(w => w.text).join(' '))) return null;
    const api = ghRefWrite(words);
    if (api === 'unknown' || api && (!BRANCH.test(api.branch) || api.branch.includes('..'))) return null;
    if (api) { found.push(api.branch); if (api.deleting) deleted.add(api.branch); continue; }
    const index = gitIndex(words);
    if (index === undefined || words[index]?.text.toLowerCase() !== 'push') continue;
    // A placed push runs in its repository, its `-C` already applied (`-C ~/x` reads the home folder).
    const place = places?.[nth++];
    const where = place?.repo ?? cwd;
    const globals = words.slice(1, index).filter((word, at, all) => !place || word.text !== '-C' && all[at - 1]?.text !== '-C');
    if (globals.some(word => word.dynamic)) return null;
    let current: string | null | undefined;
    const head = () => {
      if (current !== undefined) return current;
      const run = spawnSync('git', [...globals.map(w => w.text), 'symbolic-ref', '--short', '-q', 'HEAD'], {cwd: where, encoding: 'utf8', windowsHide: true});
      return current = run.status === 0 && run.stdout.trim() ? run.stdout.trim() : null;
    };
    const positional: string[] = [];
    let deleting = false;
    for (let at = index + 1; at < words.length; at++) {
      const word = words[at];
      if (word.dynamic) return null;
      if (word.text === '--') { for (const rest of words.slice(at + 1)) { if (rest.dynamic) return null; positional.push(rest.text); } break; }
      if (PUSH_MANY.test(word.text) || /^--(?:delete|all|mirror|tags)=/.test(word.text)) return null;
      if (PUSH_DELETE.test(word.text)) { deleting = true; continue; }
      if (PUSH_VALUE.test(word.text)) { at++; continue; }
      if (word.text.startsWith('-')) continue;
      positional.push(word.text);
    }
    const refspecs = positional.length > 1 ? positional.slice(1) : deleting ? [] : ['HEAD'];
    if (!refspecs.length) return null;
    for (const refspec of refspecs) {
      const spec = refspec.replace(/^\+/, '');
      if (deleting && spec.includes(':')) return null;
      // `:dst` deletes dst; the branch test below decides it.
      let target = spec.includes(':') ? spec.slice(spec.lastIndexOf(':') + 1) : spec;
      if (target === 'HEAD' || target === '@') { const branch = head(); if (!branch) return null; target = branch; }
      target = target.replace(/^refs\/heads\//, '');
      if (!target || target.startsWith('refs/') || !BRANCH.test(target) || target.includes('..') || target.includes('//')) return null;
      found.push(target);
      if (deleting || spec.startsWith(':')) deleted.add(target);
    }
  }
  return found.length ? [...new Set(found)] : null;
}
// Where each `git push` of a line runs: `cwd` moved by the line's own `cd`/`Set-Location`/`pushd`
// (`cwd`) and then by `git -C` (`repo`). The push's repository picks its project profile, not the
// session folder (wrong deny 27.11.2026: another project's session pushing C:\Mert\orkestra got that project's rule).
// null when a push sits where its folder cannot be told: a nested shell, a substitution, inline code,
// a dynamic or relative-to-unknown `cd`, `--git-dir`/`--work-tree`; the caller keeps the session folder.
export function pushPlaces(command: string, cwd: string): {cwd: string; repo: string}[] | null {
  return gitPlaces(command, cwd, (words, at) => words[at]?.text.toLowerCase() === 'push');
}
export const realPlace = (path: string) => { try { return realpathSync(path); } catch { return path; } };
// The same for the git runs `match` picks (a whole-tree command for the write lock, ADR-0438).
export function gitPlaces(command: string, cwd: string, match: (words: Word[], at: number) => boolean): {cwd: string; repo: string}[] | null {
  const pushes = invoked(command).runs.filter(words => { const at = gitIndex(words); return at !== undefined && match(words, at); });
  if (!pushes.length || substitutions(command).length) return null;
  const places: {cwd: string; repo: string}[] = [];
  let directory: string | null = cwd;
  const stack: (string | null)[] = [], frames: {directory: string | null; stack: (string | null)[]}[] = [];
  const moved = (words: Word[]) => {
    const {named, positional} = powershellArgs(words.filter(item => !/^\/d$/i.test(item.text)));
    const found = named.path ?? named.literalpath ?? positional[0];
    const text = found && placePath(found);
    if (!text || directory === null) return null;
    return text === '-' || /^[+-]\d+$/.test(text) ? null : resolve(directory, text);
  };
  for (const segment of segments(withoutBodies(command))) {
    if (segment.group === '(') { frames.push({directory, stack: [...stack]}); continue; }
    if (segment.group === ')') { const frame = frames.pop(); if (frame) ({directory} = frame), stack.splice(0, stack.length, ...frame.stack); continue; }
    // `GIT_SSH_COMMAND=x git -C ...` is the git run the reader found too.
    const words = commandStart(segment.words).words, head = words[0]?.dynamic ? '' : words[0]?.text.toLowerCase();
    if (head === 'cd' || head === 'chdir' || head === 'set-location' || head === 'sl') directory = words.length > 1 ? moved(words.slice(1)) : null;
    else if (head === 'pushd' || head === 'push-location') { stack.push(directory); directory = moved(words.slice(1)); }
    else if (head === 'popd' || head === 'pop-location') directory = stack.length ? stack.pop()! : null;
    const at = gitIndex(words);
    if (at === undefined || !match(words, at)) continue;
    if (directory === null || segment.words.some(word => /^GIT_(?:DIR|WORK_TREE)=/.test(word.text))) return null;
    let repo = directory;
    for (let index = 1; index < at; index++) {
      const word = words[index];
      if (/^(?:--git-dir|--work-tree)(?:=|$)/.test(word.text)) return null;
      if (word.text === '-C') { const to = words[++index], path = to && placePath(to); if (!path) return null; repo = resolve(repo, path); }
      else if (/^(?:-c|--namespace|--exec-path|--config-env)$/.test(word.text)) index++;
    }
    places.push({cwd: directory, repo});
  }
  // Every push the reader found must be placed here, or one is hidden where this walk cannot see it.
  return places.length === pushes.length ? places : null;
}
// Branch test for a push the profile rule would let through: branches outside `allowed_push_branches`
// stay closed whatever the rule. A protected branch opens only when the profile names it exactly, never
// through a wildcard, and is never deleted. `github.protected_branches` lists them per project; absent,
// the default branch, main, master and dev; `[]` protects none (ADR-0562).
const PROTECTED_BRANCHES = ['main', 'master', 'dev'];
export function pushRefusal(event: HookEvent, github: Bag): {key: string; arg: string} | null {
  const patterns: string[] = Array.isArray(github?.allowed_push_branches) ? github.allowed_push_branches : [];
  const arg = (branch?: string) => JSON.stringify({branch, patterns});
  const named = event.tool === 'mcp' ? pick(event.args, ['branch']) : undefined;
  const deleted = new Set<string>();
  const branches = event.tool === 'shell' && event.command ? pushBranches(event.command, event.cwd, deleted)
    : typeof named === 'string' && BRANCH.test(named) && !named.includes('..') ? [named] : null;
  if (!branches) return {key: 'push_unresolved', arg: arg()};
  const closed: string[] = Array.isArray(github?.protected_branches) ? github.protected_branches
    : [...PROTECTED_BRANCHES, ...(typeof github?.default_branch === 'string' ? [github.default_branch] : [])];
  for (const branch of branches) {
    // A profile that names main opens pushes to it, never its deletion (ADR-0557).
    if (closed.includes(branch) && deleted.has(branch)) return {key: 'push_delete_protected', arg: arg(branch)};
    if (closed.includes(branch) && !patterns.includes(branch)) return {key: 'push_protected', arg: arg(branch)};
    if (!patterns.some(pattern => branchMatches(pattern, branch))) return {key: 'push_unlisted', arg: arg(branch)};
  }
  return null;
}
// ADR-0561: a `gh api` write to a branch is a push. DELETE …/git/refs/heads/X and POST …/branches/X/rename
// remove X; PATCH …/git/refs/heads/X moves it, a rewrite with `force=true` or a body from a file (`--input`).
// 'unknown' when a dynamic word may hide such a write; undefined for anything else (reads, tags, other paths).
const GH_REF = /^\/?repos\/[^/]+\/[^/]+\/(?:git\/refs\/heads\/(.+)|branches\/(.+)\/rename)$/;
// POST …/git/refs opens the branch of `ref`, POST …/merges writes to `base`, PUT and DELETE …/contents/… to `branch`.
const GH_FIELD: [RegExp, RegExp, string][] = [[/^\/?repos\/[^/]+\/[^/]+\/git\/refs$/, /^POST$/, 'ref'],
  [/^\/?repos\/[^/]+\/[^/]+\/merges$/, /^POST$/, 'base'], [/^\/?repos\/[^/]+\/[^/]+\/contents\//, /^(?:PUT|DELETE)$/, 'branch']];
const GH_VALUE = /^(?:-H|--header|-q|--jq|-t|--template|--hostname|--cache|-p|--preview)$/;
function ghRefWrite(words: Word[]): {branch: string; deleting: boolean; force: boolean} | 'unknown' | undefined {
  if (words[0]?.dynamic || words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '') !== 'gh' || words[1]?.text !== 'api') return undefined;
  let method: string | undefined, endpoint: Word | undefined;
  const named: Record<string, Word> = {};
  let fields = false, force = false, input = false, hidden = false;
  for (let at = 2; at < words.length; at++) {
    const text = words[at].text, eq = text.indexOf('=');
    hidden ||= words[at].dynamic;
    const [flag, inline] = text.startsWith('--') && eq > 0 ? [text.slice(0, eq), text.slice(eq + 1)] : /^-X./.test(text) ? ['-X', text.slice(2)] : [text, undefined];
    const value = () => { hidden ||= inline === undefined && !!words[at + 1]?.dynamic; return inline ?? words[++at]?.text ?? ''; };
    if (flag === '-X' || flag === '--method') method = value().toUpperCase();
    else if (/^(?:-f|-F|--field|--raw-field)$/.test(flag)) {
      fields = true;
      const from = words[inline === undefined ? at + 1 : at], pair = value(), cut = pair.indexOf('=');
      force ||= /^force=(?:true|1)?$/i.test(pair);
      if (cut > 0) named[pair.slice(0, cut)] = {text: pair.slice(cut + 1), dynamic: !!from?.dynamic};
    }
    else if (flag === '--input') { input = true; value(); }
    else if (GH_VALUE.test(flag)) value();
    else if (!flag.startsWith('-')) endpoint ??= words[at];
  }
  const verb = method ?? (fields || input ? 'POST' : 'GET');
  if (verb === 'GET') return undefined;
  const path = endpoint?.text.split('?')[0] ?? '', wanted = GH_FIELD.find(([place, verbs]) => place.test(path) && verbs.test(verb))?.[2];
  if (wanted) {
    const field = named[wanted], branch = field?.text.replace(/^refs\/heads\//, '') ?? '';
    if (!field || field.dynamic) return 'unknown';   // a body from a file, or the default branch
    return /^refs\/(?!heads\/)/.test(branch) ? undefined : {branch, deleting: false, force: false};
  }
  if (hidden) return /refs|branches/.test(words.map(w => w.text).join(' ')) || /\/(?:merges$|contents\/)/.test(path) ? 'unknown' : undefined;
  const match = GH_REF.exec(path);
  if (!match) return undefined;
  // An encoded name (`feature%2Fx`) fails the branch test later and stays closed.
  const branch = match[1] ?? match[2];
  if (match[2] !== undefined) return verb === 'POST' ? {branch, deleting: true, force: false} : undefined;
  return verb === 'DELETE' ? {branch, deleting: true, force: false} : verb === 'PATCH' ? {branch, deleting: false, force: force || input} : undefined;
}
// `gh [-R repo] pr create|edit|comment|close|merge` → the action.
function ghPr(words: Word[]) {
  if (words[0]?.dynamic || words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '') !== 'gh') return undefined;
  // `gh api -X PUT repos/o/r/pulls/5/merge` merges too; without PUT it only asks.
  if (words[1]?.text === 'api') return words.some(word => /^\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/merge$/.test(word.text))
    && words.some(word => /^(?:-X|--method=)?PUT$/i.test(word.text)) ? 'merge' : undefined;
  let index = 1;
  while (words[index] && words[index].text.startsWith('-')) index += /^(?:-R|--repo)$/.test(words[index].text) ? 2 : 1;
  const action = words[index]?.text === 'pr' ? words[index + 1]?.text.toLowerCase() : undefined;
  return action && /^(?:create|edit|comment|close|merge)$/.test(action) ? action : undefined;
}
// ADR-0582: an AI tool's name in a branch this call opens, or an attribution in the PR, issue, comment or release
// text it publishes; the text found, or null. A body file is read; one that cannot be read here is left to the platform.
const GH_TEXT = /^(?:(?:pr|issue) (?:create|edit|comment|review|close|merge)|release (?:create|edit)|gist create|api) /;
export function aiTrace(event: HookEvent): string | null {
  if (event.tool === 'mcp') return externalAction(event) ? attribution(strings(event.args).join('\n')) : null;
  if (event.tool !== 'shell' || !event.command) return null;
  for (const words of invoked(event.command).runs) {
    const texts = words.map(word => word.text), sub = gitSubcommand(words);
    if (sub) {
      const rest = texts.slice(gitIndex(words)! + 1), at = rest.findIndex(text => /^(?:-[bBcC]|--create|--orphan|-[mM]|--move)$/.test(text));
      const names = sub === 'branch' ? (rest.some(text => /^(?:-[dDral]|--(?:delete|list|contains|merged|no-merged|all|remotes))/.test(text)) ? [] : at >= 0 ? rest.slice(-1) : rest.slice(0, 1))
        : /^(?:checkout|switch|worktree)$/.test(sub) && at >= 0 ? rest.slice(at + 1, at + 2) : [];
      const name = names.find(aiBranch);
      if (name) return name;
    }
    if (texts[0]?.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '') !== 'gh') continue;
    const args = /^(?:-R|--repo)$/.test(texts[1]) ? texts.slice(3) : texts.slice(1);
    if (!GH_TEXT.test(args.join(' ') + ' ')) continue;
    const bodies = args.flatMap((text, index) => {
      const file = /^(?:-F|--body-file|--notes-file|--input)$/.test(args[index - 1] ?? '') ? text.replace(/^\w+=@/, '') : /^(?:--(?:body-file|notes-file|input)=|\w+=@)(.+)$/.exec(text)?.[1];
      try { if (file && file !== '-') return [readFileSync(resolve(event.cwd, file), 'utf8')]; } catch { /* not a file here */ }
      return [text.replace(/^(?:--\w[\w-]*|\w+)=/, '')];
    });
    // The whole command too: a heredoc body reaches gh through stdin or a substitution.
    const hit = attribution([...bodies, event.command].join('\n'));
    if (hit) return hit;
  }
  return null;
}
const strings = (value: unknown): string[] => typeof value === 'string' ? [value]
  : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
// ---- record ----------------------------------------------------------------------------------
export function git(cwd: string, args: string[]) {
  const result = spawnSync('git', args, {cwd, encoding:'utf8', windowsHide:true, timeout:10000});
  return result.status === 0 ? result.stdout.trim() : null;
}

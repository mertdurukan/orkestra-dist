// Self-update runtime (ADR-0406). Every platform package runs the product through entry.mjs, which picks
// the newest signed product this device downloaded (<runtime>/versions/<stamp>) or the package's own copy,
// whichever was published later, and starts a background update check at most once an hour per platform.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export const CHECK_MS = 3600_000;
const LOCK_STALE_MS = 10 * 60_000; // Same as updater.mts: let the updater reclaim stale locks.
const STAMP = /^[0-9a-f]{12}$/;

// Outside AppData: the Claude desktop app is packaged (MSIX) and its AppData writes go to a private copy (ADR-0376).
export const runtimeRoot = (env = process.env) => env.ORKESTRA_RUNTIME || join(homedir(), ".orkestra", "runtime");
export const updatesOff = (env = process.env) => env.ORKESTRA_UPDATE === "off";

export function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

export function writeJsonAtomic(path, data) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n");
  renameSync(temp, path);
}

// The product directory to run: the downloaded one when it was published no earlier than the package's copy
// (a package built or installed later wins until a newer release arrives).
export function productDir(root, env = process.env) {
  const bundled = { dir: join(root, "product"), runtime: false };
  if (updatesOff(env)) return bundled;
  const current = readJson(join(runtimeRoot(env), "current.json"));
  if (!current || !STAMP.test(String(current.stamp))) return bundled;
  const published = String(readJson(join(root, "orkestra-platform.json"))?.published ?? "");
  if (String(current.published ?? "") < published) return bundled;
  const dir = join(runtimeRoot(env), "versions", current.stamp);
  return existsSync(join(dir, "hooks.mts")) ? { dir, runtime: true, stamp: current.stamp } : bundled;
}

// Only the launching package gets synced. A check on another platform (or a legacy last-check)
// cannot stand in for it. Mark before spawning; a busy child can undo its own mark.
export function scheduleCheck(root, dir, env = process.env, now = Date.now()) {
  if (updatesOff(env)) return false;
  const runtime = runtimeRoot(env);
  const platform = readJson(join(root, "orkestra-platform.json"))?.platform;
  const key = ["claude-code", "cursor", "antigravity"].includes(platform) ? platform : "unknown";
  const mark = join(runtime, `last-check-${key}`);
  try { if (now - statSync(mark).mtimeMs < CHECK_MS) return false; } catch { /* never checked */ }
  try { if (now - statSync(join(runtime, "update.lock")).mtimeMs < LOCK_STALE_MS) return false; } catch { /* free */ }
  const updater = join(dir, "updater.mts");
  if (!existsSync(updater)) return false;
  const scheduled = `${now}-${process.pid}`;
  const retry = () => {
    try { if (readFileSync(mark, "utf8") === scheduled) unlinkSync(mark); } catch { /* gone */ }
  };
  try {
    mkdirSync(runtime, { recursive: true });
    writeFileSync(mark, scheduled);
    spawn(process.execPath, [updater, "check", "--root", root, "--scheduled", scheduled],
      { detached: true, stdio: "ignore", windowsHide: true, cwd: runtime, env }).on("error", retry).unref();
    return true;
  } catch { retry(); return false; }
}

// A downloaded product that does not load is set aside: the previous one runs again, or the package's copy.
export function markBad(stamp, env = process.env) {
  const runtime = runtimeRoot(env);
  try {
    const bad = readJson(join(runtime, "bad.json"));
    const list = Array.isArray(bad) ? bad : [];
    if (!list.includes(stamp)) writeJsonAtomic(join(runtime, "bad.json"), [...list, stamp]);
    const current = readJson(join(runtime, "current.json"));
    if (current?.stamp !== stamp) return;
    const previous = current.previous;
    if (previous && STAMP.test(String(previous.stamp)) && !list.includes(previous.stamp)
        && existsSync(join(runtime, "versions", previous.stamp, "hooks.mts")))
      writeJsonAtomic(join(runtime, "current.json"), { ...previous, previous: null });
    else unlinkSync(join(runtime, "current.json"));
  } catch { /* the package's copy runs */ }
}

const LOAD_ERRORS = new Set(["ERR_MODULE_NOT_FOUND", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_INVALID_TYPESCRIPT_SYNTAX",
  "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX", "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING"]);
export const loadFailure = error => error instanceof SyntaxError || LOAD_ERRORS.has(error?.code);

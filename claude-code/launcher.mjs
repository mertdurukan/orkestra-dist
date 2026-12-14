import { readFileSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectCapture, probe } from "./probe.mjs";
import { productDir } from "./runtime.mjs";
import { selectedSettings } from "./selection.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const metadata = JSON.parse(readFileSync(join(root, "orkestra-platform.json"), "utf8"));
const taskCommands = new Set([
  "profile", "start", "status", "checkpoint",
  "close", "archive", "handoff", "pause", "cancel", "resume", "replan",
  "approve", "summary", "metrics",
]);
const settingsCommands = new Set(["settings-path", "init", "settings-export", "settings-import", "settings-set", "settings-location", "settings-ui", "doctor", "tools", "usage"]);
const usage = "node launcher.mjs --surface <cli|ide> <help|probe|inspect-capture|settings|transfer|init|doctor|settings-export|settings-import|settings-set|tools|usage|commands|task>";

// `/orkestra:help`: read from the installed package each time, so a command or skill added later is listed too.
// The user's everyday commands come first in this order; an alias sits right after the command it copies (ADR-0534).
const FREQUENT = ["help", "devam", "handoff", "is-raporu", "planla", "sorgula"];
const SAME_AS = { takeover: "handoff", "work-report": "is-raporu", probe: "sorgula" };
function listCommands() {
  const read = (kind, base, file) => {
    const text = readFileSync(file, "utf8");
    const line = text.split(/\r?\n/).find(l => l.startsWith("description:")) ?? "";
    const entry = { kind, name: `/orkestra:${base}`, description: line.slice(12).trim().replace(/^["']|["']$/g, ""),
      user_only: /^disable-model-invocation:\s*true\s*$/m.test(text) };
    if (SAME_AS[base]) entry.same_as = `/orkestra:${SAME_AS[base]}`;
    entry.frequent = FREQUENT.includes(SAME_AS[base] ?? base);
    return entry;
  };
  const entries = [];
  const commands = join(root, "commands");
  if (existsSync(commands)) {
    for (const name of readdirSync(commands).filter(n => n.endsWith(".md")).sort()) entries.push(read("command", name.slice(0, -3), join(commands, name)));
  }
  const skills = join(root, "skills");
  if (existsSync(skills)) {
    for (const name of readdirSync(skills).sort()) {
      if (existsSync(join(skills, name, "SKILL.md"))) entries.push(read("skill", name, join(skills, name, "SKILL.md")));
    }
  }
  const rank = entry => {
    const base = (entry.same_as ?? entry.name).slice(10);
    const top = FREQUENT.indexOf(base);
    return [top < 0 ? FREQUENT.length : top, entry.kind === "command" ? 0 : 1, base, entry.same_as ? 1 : 0];
  };
  return entries.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
  });
}

function printGuide(names) {
  for (const name of names) {
    process.stdout.write(readFileSync(join(root, "docs", name + ".md"), "utf8") + "\n");
  }
}

// The product entry runs in this process: a second Node start-up cost ~150-200 ms per task command
// (I-277, ADR-0366). The entry reads its arguments from process.argv and sets process.exitCode.
async function core(args) {
  // ADR-0406: the newest signed product on the device, or this package's copy.
  const product = metadata.product ? join(productDir(root).dir, basename(metadata.product)) : "";
  if (!product || !existsSync(product)) {
    throw new Error("Node ürün girişi bu pakete eklenmemiş.");
  }
  process.argv = [process.execPath, product, ...args];
  process.exitCode = undefined;
  await import(pathToFileURL(product).href);
  return process.exitCode ?? 0;
}

function task(surface, options) {
  const { positionals, tokens } = parseArgs({
    args: options,
    options: { project: { type: "string" }, model: { type: "string" } },
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const action = tokens.find(token => token.kind === "positional");
  // Help needs no project: the core returns every command's syntax line.
  if (options.includes("--help") || options.includes("-h")) return core(["--help"]);
  // Project-free pure decision: continue, compact or hand off.
  if (action && positionals[0] === "continuation" && action.index === 0) return core(options);
  if (!action || !taskCommands.has(positionals[0])) {
    throw new Error("Önce proje/model bilgisi ve bir görev komutu girin.");
  }
  const prefix = parseArgs({
    args: options.slice(0, action.index),
    options: { project: { type: "string" }, model: { type: "string" } },
  }).values;
  if (!prefix.project) throw new Error("--project zorunludur.");
  if (positionals[0] === "start" && !prefix.model) throw new Error("--model zorunludur.");
  const args = ["--platform", metadata.platform, "--surface", surface, "--project", prefix.project];
  if (prefix.model) args.push("--model", prefix.model);
  const rest = options.slice(action.index);
  if (rest.some(arg => /^--(?:platform|surface|project|model)(?:=|$)/.test(arg))) {
    throw new Error("Görev yönlendirme seçenekleri yalnız görev komutundan önce kullanılabilir.");
  }
  return core([...args, ...rest]);
}

async function main(args) {
  if (args.length === 0 || args[0] === "--help") {
    console.log(usage);
    return 0;
  }
  const [flag, surface, command, ...options] = args;
  if (flag !== "--surface" || !["cli", "ide"].includes(surface) || !command) {
    throw new Error(usage);
  }
  if (command === "task") return task(surface, options);
  if (command === "settings-import" && options.some(arg => /^--select(?:=|$)/.test(arg))) {
    return selectedSettings(options, core);
  }
  if (settingsCommands.has(command)) return core([command, ...options]);
  if (command === "probe") {
    const { values } = parseArgs({ args: options, options: { version: { type: "string" } } });
    console.log(JSON.stringify(probe(metadata, surface, values.version), null, 2));
    return 0;
  }
  if (command === "inspect-capture") {
    if (surface !== "cli" || options.length !== 1) throw new Error("CLI olay kaydı dosyası gerekli.");
    console.log(JSON.stringify(inspectCapture(metadata.platform, options[0]), null, 2));
    return 0;
  }
  if (command === "settings") {
    if (!options.length) return core(["settings-path"]);
    // Every platform: the settings page (all files on one screen, checked before saving).
    if (options.length !== 1 || options[0] !== "--open") throw new Error("Ayar sayfasını açmak için --open kullanın.");
    return core(["settings-ui"]);
  }
  if (command === "commands") {
    console.log(JSON.stringify(listCommands(), null, 2));
    return 0;
  }
  if (options.length) throw new Error("Beklenmeyen komut argümanı.");
  if (command === "help") printGuide(["kurulum", "ayarlar", "tasima"]);
  else if (command === "transfer") printGuide(["tasima"]);
  else throw new Error(usage);
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}


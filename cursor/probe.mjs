import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, join, isAbsolute } from "node:path";

const capability = (surface, flagship) => ({
  programmatic_start: surface === "cli" ? "documented_pending" : "unsupported",
  resume: surface === "cli" ? "documented_pending" : "manual",
  new_chat: surface === "cli" ? "documented_pending" : "manual",
  pause: "unsupported",
  cancel: "manual",
  usage: surface === "cli" && flagship !== "cursor" ? "documented_pending" : "manual",
  permission_denial: surface === "cli" ? "documented_pending" : "manual",
  archive: "manual",
});

const commands = {
  "claude-code": { cli: ["claude"], ide: [] },
  cursor: { cli: ["cursor-agent", "agent"], ide: ["cursor"] },
  antigravity: { cli: ["agy"], ide: ["antigravity"] },
};

function executable(names) {
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".ps1", ".bat"] : [""];
  const directories = (process.env.PATH ?? "").split(delimiter)
    .map(directory => directory.replace(/^"(.*)"$/, "$1")).filter(isAbsolute);
  for (const name of names) for (const directory of directories) for (const suffix of suffixes) {
    const candidate = join(directory, name + suffix);
    if (existsSync(candidate) && statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return null;
}

export function probe(metadata, surface, version) {
  const platform = metadata.platform;
  if (version && !/^\d+(?:\.\d+)+(?:[-+][a-z\d.-]+)?$/i.test(version)) {
    throw new Error("Beklenen sürüm örneği 1.2.3 veya 2026.11.22-build.");
  }
  return {
    platform, surface,
    adapter_version: metadata.version,
    discovered_executable: executable(commands[platform][surface]),
    installed_version: version ?? null,
    version_source: version ? "caller_reported" : null,
    model: null,
    authority_scope: "orchestrator_only",
    full_enforcement_verified: false,
    automatic_external_writes: false,
    automated_handoff: false,
    capabilities: capability(surface, platform),
    local_task_controls: metadata.product ? ["start", "status", "pause", "resume", "cancel", "handoff", "archive"] : [],
  };
}

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const usageKeys = new Set([
  "input_tokens", "output_tokens", "cache_read_input_tokens",
  "cache_creation_input_tokens", "cache_read_tokens", "thinking_tokens", "total_tokens",
]);

export function inspectCapture(platform, path) {
  const antigravity = platform === "antigravity";
  let initial, terminal, denied = false;
  for (const line of readFileSync(path, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error("CLI olay kaydında geçersiz JSON satırı bulundu.");
    }
    if (!object(event) || terminal !== undefined) throw new Error("Geçersiz CLI olay akışı.");
    const kind = antigravity ? event.event : event.type;
    const starts = antigravity ? kind === "init" : kind === "system" && event.subtype === "init";
    if (starts) {
      if (initial !== undefined) throw new Error("Birden fazla oturum başlangıcı.");
      initial = antigravity ? event.init : event;
      if (!object(initial)) throw new Error("Geçersiz oturum başlangıcı.");
    }
    if (kind === "result") {
      terminal = antigravity ? event.result : event;
      if (!object(terminal)) throw new Error("Geçersiz sonuç olayı.");
    }
    if (antigravity) {
      denied ||= ["DENIED", "PERMISSION_DENIED", "REJECTED"].includes(event.step_update?.state);
    }
  }
  if (!initial || !terminal) throw new Error("Başlangıç veya sonuç olayı eksik.");
  denied ||= Array.isArray(terminal.permission_denials) && terminal.permission_denials.length > 0;
  // Any reported model is kept: no fixed model family per platform.
  const model = !antigravity && typeof initial.model === "string"
    && /^[A-Za-z0-9][A-Za-z0-9 ._:\/()-]{0,127}$/.test(initial.model.trim())
    ? initial.model.trim() : null;
  const usage = Object.fromEntries(Object.entries(terminal.usage ?? {})
    .filter(([key, value]) => usageKeys.has(key) && Number.isSafeInteger(value) && value >= 0));
  return {
    platform, surface: "cli", source: "provided_capture",
    model, model_reported: model !== null,
    permission_denial_observed: denied,
    provider_reported_success: antigravity
      ? terminal.status === "SUCCESS" : terminal.subtype === "success" && terminal.is_error === false,
    usage, authority_scope: "orchestrator_only", full_enforcement_verified: false, task_done: false,
  };
}


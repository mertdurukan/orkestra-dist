import { closeSync, mkdtempSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

export async function selectedSettings(args, importPolicy) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { select: { type: "string", multiple: true }, apply: { type: "boolean" } },
  });
  if (positionals.length !== 1 || !values.select?.length) {
    throw new Error("Bir ayar dosyası ve en az bir --select <proje> gerekli.");
  }
  const source = readFileSync(positionals[0], "utf8");
  if (Buffer.byteLength(source) > 1024 * 1024) throw new Error("Ayar dosyası çok büyük.");
  const { default: yaml } = await import("./product/vendor/yaml/dist/index.js");
  const { validateConfig } = await import("./product/policy.mts");
  const doc = yaml.parseDocument(source, { version: "1.2", uniqueKeys: true, strict: true, stringKeys: true });
  if (doc.errors.length || doc.warnings.length || doc.directives.yaml.version !== "1.2") {
    throw new Error("Geçersiz YAML 1.2 ayar dosyası.");
  }
  const incoming = validateConfig(doc.toJS({ maxAliasCount: 0 }));
  const projects = Object.fromEntries([...new Set(values.select)].map(id => {
    if (!Object.hasOwn(incoming.projects, id)) throw new Error("Seçilen proje dosyada yok.");
    return [id, incoming.projects[id]];
  }));
  const directory = mkdtempSync(join(tmpdir(), "orkestra-import-"));
  const path = join(directory, "selection.yaml");
  let created = false;
  try {
    const file = openSync(path, "wx", 0o600);
    created = true;
    try {
      writeFileSync(file, JSON.stringify({ schema_version: incoming.schema_version, projects }));
    } finally {
      closeSync(file);
    }
    // Awaited here: the selection file is removed in `finally` and must outlive the import.
    return await importPolicy(["settings-import", path, ...(values.apply ? ["--apply"] : [])]);
  } finally {
    if (created) unlinkSync(path);
    rmdirSync(directory);
  }
}


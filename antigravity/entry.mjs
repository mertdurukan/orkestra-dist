#!/usr/bin/env node
// Stable hook entry (ADR-0406): `node entry.mjs <script>.mts ...arguments` runs that product script in this
// process from the product runtime.mjs picks. A downloaded product that fails to load is set aside and the
// package's own copy runs instead, so a broken release never stops a hook.
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadFailure, markBad, productDir, scheduleCheck } from "./runtime.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const [script, ...rest] = process.argv.slice(2);
if (!/^[a-z-]+\.mts$/.test(script ?? "")) {
  console.error("usage: node entry.mjs <script>.mts [arguments]");
  process.exit(2);
}
// Commands the product prints (task launcher) name this package, not the shared runtime folder.
process.env.ORKESTRA_PACKAGE_ROOT = root;
const run = dir => {
  process.argv = [process.argv[0], join(dir, script), ...rest];
  return import(pathToFileURL(join(dir, script)).href);
};
const chosen = productDir(root);
scheduleCheck(root, chosen.dir);
try {
  await run(chosen.dir);
} catch (error) {
  if (!chosen.runtime || !loadFailure(error)) throw error;
  markBad(chosen.stamp);
  await run(join(root, "product"));
}

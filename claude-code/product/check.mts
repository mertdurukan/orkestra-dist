// ADR-0435: the pre-push suites (CLAUDE.md) at once, as `doctor --all` runs them, without its install and
// database checks. Exit 1 when one fails; its line names the command that shows the details.
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SUITES, report, tests} from './health.mts';

const started = Date.now();
const items = await tests(SUITES, dirname(fileURLToPath(import.meta.url)));
console.log(report(items) + `\n${((Date.now() - started) / 1000).toFixed(1)} s`);
process.exitCode = items.some(i => i.status !== 'ok') ? 1 : 0;

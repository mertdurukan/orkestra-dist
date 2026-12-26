// Environment contract (ADR-0396): each project names where a change is tried (`work`), what it must
// be correct against (`reference`) and where it lands (`deploy`). A test database is a place to try
// things, not the source of truth; mixing the two built a whole flow on the wrong schema (27.11.2026).
export const ENV_ROLES = ['work', 'reference', 'deploy'];
export const ENV_FIELDS = ['environment', 'repository', 'branch', 'server', 'database', 'schema'];
type Bag = Record<string, any>;

export function validateEnvironments(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid configuration mapping');
  for (const [role, entry] of Object.entries(value as Bag)) {
    if (!ENV_ROLES.includes(role)) throw new Error('unknown or invalid setting: environments.' + role);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid configuration mapping');
    for (const [key, item] of Object.entries(entry as Bag)) {
      if (!ENV_FIELDS.includes(key)) throw new Error('unknown or invalid setting: environments.' + role + '.' + key);
      if (typeof item !== 'string' || !item.trim()) throw new Error(`invalid operation target: environments.${role}.${key}`);
    }
    if ((entry as Bag).repository && !/^[\w.-]+\/[\w.-]+$/.test((entry as Bag).repository)) throw new Error('invalid github repository');
  }
}

// One line per role for the model's context; null when the project declares none.
export function describeEnvironments(environments: unknown): string | null {
  if (!environments || typeof environments !== 'object') return null;
  const lines = ENV_ROLES.filter(role => Object.hasOwn(environments as Bag, role)).map(role => {
    const entry = (environments as Bag)[role];
    return role + ': ' + ENV_FIELDS.filter(key => entry[key]).map(key => key + '=' + entry[key]).join(', ');
  });
  return lines.length ? lines.join('\n') : null;
}

// A project that reaches a database or repository but declares no roles cannot tell trial from truth.
export function needsEnvironments(policy: Bag) {
  return !policy.environments && !!(policy.postgresql?.database || policy.github?.repository);
}

// Catalog snapshot both databases answer read-only; `env-check` compares two saved results.
export const CATALOG_SQL = "SELECT table_schema, table_name, column_name, data_type, is_nullable FROM information_schema.columns"
  + " WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY table_schema, table_name, ordinal_position";

type Column = {table_schema: string; table_name: string; column_name: string; data_type: string; is_nullable: string};
function rows(value: unknown): Column[] {
  const list = Array.isArray(value) ? value : (value as Bag)?.rows;
  if (!Array.isArray(list)) throw new Error('snapshot must be a JSON array of catalog rows');
  for (const row of list)
    for (const key of ['table_schema', 'table_name', 'column_name', 'data_type', 'is_nullable'])
      if (typeof row?.[key] !== 'string') throw new Error('snapshot row lacks ' + key);
  return list;
}
// With a schema on both roles, rows outside it are left out and columns are keyed by table.column, so
// a test schema of another name still compares; otherwise the key carries the schema.
function keyed(list: Column[], schema?: string) {
  const map = new Map<string, Column>();
  for (const row of list) {
    if (schema && row.table_schema !== schema) continue;
    map.set((schema ? '' : row.table_schema + '.') + row.table_name + '.' + row.column_name, row);
  }
  return map;
}
export function compareSchemas(work: unknown, reference: unknown, schemas: {work?: string; reference?: string} = {}) {
  const both = !!(schemas.work && schemas.reference);
  const a = keyed(rows(work), both ? schemas.work : undefined), b = keyed(rows(reference), both ? schemas.reference : undefined);
  const missing = [...b.keys()].filter(key => !a.has(key));
  const extra = [...a.keys()].filter(key => !b.has(key));
  const changed = [...b.keys()].filter(key => a.has(key)).flatMap(key => {
    const x = a.get(key)!, y = b.get(key)!;
    return x.data_type !== y.data_type || x.is_nullable !== y.is_nullable
      ? [{column: key, work: x.data_type + (x.is_nullable === 'YES' ? ' null' : ' not null'),
        reference: y.data_type + (y.is_nullable === 'YES' ? ' null' : ' not null')}] : [];
  });
  return {drift: !!(missing.length || extra.length || changed.length), compared: b.size, missing, extra, changed};
}

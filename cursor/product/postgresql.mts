import {digest} from './state.mts';
import {resolveCredential,type CredentialSources} from './policy.mts';
import type {Connector,Fence,Operation,Outcome} from './execution.mts';

type Row = Record<string, unknown>;
type Query = (sql:string,parameters?:unknown[])=>Promise<Row[]>;
type Session = <T>(readOnly:boolean,work:(query:Query)=>Promise<T>)=>Promise<T>;
type Table = {key:string; columns:string[]};
type Administration = {memberships:Record<string,string[]>; newColumns:Record<string,Record<string,string>>};
function ident(value: unknown) {
  if(typeof value!=='string'||!(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/).test(value))
    throw new Error('invalid PostgreSQL identifier');
  return '"'+value+'"';
}
const uncertain = ():Outcome=>({status:'uncertain'});
export class PostgreSQL implements Connector {
  session:Session; management?:Session; target:Record<string,string>; tables:Record<string,Table>; journal:string; administration?:Administration;
  constructor(session:Session,target:Record<string,string>,tables:Record<string,Table>,journal:string,management?:Session,administration?:Administration){
    this.session=session;this.management=management;this.administration=administration;this.target={...target};this.tables=structuredClone(tables);
    this.journal=ident(target.schema)+'.'+ident(journal);
    if(Object.hasOwn(tables,journal)) throw new Error('journal may not be a data target');
  }
  scope(op:Operation) {
    for(const key of ['server','database','schema','environment'])
      if(!this.target[key]||op.target[key]!==this.target[key]) throw new Error('database binding mismatch');
  }
  async bound<T>(session:Session,readOnly:boolean,work:(q:Query)=>Promise<T>) {
    return session(readOnly,async q=>{
      await q("SET LOCAL statement_timeout = '5s'");
      // A queued ACCESS EXCLUSIVE (TRUNCATE, ALTER) blocks every later reader; give up fast with 55P03 (ADR-0389).
      await q("SET LOCAL lock_timeout = '2s'");
      const [row]=await q("SELECT current_database() AS db, current_setting('transaction_read_only') AS read_only");
      if(row?.db!==this.target.database || (readOnly && row.read_only!=='on'))
        throw new Error('unexpected database or transaction mode');
      return work(q);
    });
  }
  table(op:Operation) {
    const name=op.target.table;
    if(!Object.hasOwn(this.tables,name)) throw new Error('table outside allowlist');
    const t=this.tables[name];
    const columns=[...new Set([t.key,...t.columns])].map(ident).join(', ');
    return {relation:ident(this.target.schema)+'.'+ident(name),t,columns,key:ident(t.key)};
  }
  async row(q:Query,op:Operation,lock=false) {
    const {relation,columns,key}=this.table(op);
    if(!['number','string'].includes(typeof op.target.key)) throw new Error('a scalar row key is required');
    const rows=await q(`SELECT ${columns} FROM ${relation} WHERE ${key}=$1${lock?' FOR UPDATE':''}`,[op.target.key]);
    if(rows.length>1) throw new Error('row key is not unique');
    return rows[0]??null;
  }
  admin(op:Operation) {
    if(!this.management||!this.administration||this.target.environment==='production')
      throw new Error('separate administration identity and allowlist required');
    if(op.action==='manage_roles') {
      const {role,member}=op.target;
      if(!Object.hasOwn(this.administration.memberships,role)||
         !this.administration.memberships[role].includes(member)||
         !['grant','revoke'].includes(op.effect.change))
        throw new Error('membership change is outside allowlist');
      const query='SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON m.roleid=r.oid JOIN pg_catalog.pg_roles u ON m.member=u.oid WHERE r.rolname=$1 AND u.rolname=$2';
      const sql=op.effect.change==='grant'
        ? 'GRANT '+ident(role)+' TO '+ident(member) : 'REVOKE '+ident(role)+' FROM '+ident(member);
      return {versions:async(q:Query)=>digest(await q(query,[role,member])),sql, key:digest([role,member])};
    }
    if(op.action!=='ddl'||op.effect.change!=='add_nullable_column') throw new Error('unsupported administration action');
    const {table,column}=op.target;
    const relation=this.table(op).relation;
    if(!Object.hasOwn(this.administration.newColumns,table)||
       !Object.hasOwn(this.administration.newColumns[table],column))
      throw new Error('column is outside administration allowlist');
    const type=this.administration.newColumns[table][column];
    if(!['text','integer','boolean','date'].includes(type)||op.effect.type!==type) throw new Error('unsupported planned column type');
    return {versions:async(q:Query)=>digest(await q(
      'SELECT data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name=$3',
      [this.target.schema,table,column])),
      sql:'ALTER TABLE '+relation+' ADD COLUMN '+ident(column)+' '+type,key:digest([this.target.schema,table,column])};
  }
  async observe(op:Operation) {
    this.scope(op);
    if(['manage_roles','ddl'].includes(op.action)) {
      const admin=this.admin(op);
      return this.bound(this.management!,true,admin.versions);
    }
    if(!['create','update','delete'].includes(op.action)) throw new Error('unsupported PostgreSQL operation');
    return this.bound(this.session,true,async q=>digest(await this.row(q,op)));
  }
  // Writes call fence inside the transaction after the mutation and before commit;
  // a denial throws, so the session rolls back the mutation and its journal row.
  async send(op:Operation,id:string,fence?:Fence):Promise<Outcome> {
    this.scope(op);
    if(op.action==='read') {
      const {relation,columns}=this.table(op);
      const limit=op.target.limit??50;
      if(!Number.isSafeInteger(limit)||limit<1||limit>100) throw new Error('invalid row limit');
      const data=await this.bound(this.session,true,q=>q(`SELECT ${columns} FROM ${relation} LIMIT $1`,[limit]));
      return {status:'applied',data};
    }
    if(op.action==='inspect_roles') {
      if(!this.management) throw new Error('separate metadata identity unavailable');
      const data=await this.bound(this.management,true,q=>q('SELECT rolname FROM pg_catalog.pg_roles WHERE rolname=$1',[op.target.role]));
      return {status:'applied',data};
    }
    if(['manage_roles','ddl'].includes(op.action)) {
      const admin=this.admin(op);
      return this.bound(this.management!,false,async q=>{
        await q('SELECT pg_advisory_xact_lock(hashtext($1))',[admin.key]);
        const previous=await q(`SELECT operation_id FROM ${this.journal} WHERE operation_id=$1`,[id]);
        if(previous.length) return {status:'applied',receipt:id};
        if(await admin.versions(q)!==op.expected) return {status:'not_applied'};
        await q(admin.sql);
        await q(`INSERT INTO ${this.journal}(operation_id) VALUES($1)`,[id]);
        fence?.();
        return {status:'applied',receipt:id};
      });
    }
    if(!['create','update','delete'].includes(op.action)||this.target.environment==='production')
      throw new Error('unsupported PostgreSQL write');
    return this.bound(this.session,false,async q=>{
      // A unique journal key makes the mutation and its receipt one transaction.
      const claimed=await q(`INSERT INTO ${this.journal}(operation_id) VALUES($1)
        ON CONFLICT DO NOTHING RETURNING operation_id`,[id]);
      if(!claimed.length) return {status:'applied',receipt:id};
      const before=await this.row(q,op,true);
      if(digest(before)!==op.expected || (op.action==='create' && before) ||
         (op.action!=='create' && !before)) {
        await q(`DELETE FROM ${this.journal} WHERE operation_id=$1`,[id]);
        return {status:'not_applied'};
      }
      const {relation,t,key}=this.table(op);
      const entries=Object.entries(op.effect.values??{});
      if(entries.some(([column,value])=>column===t.key||!t.columns.includes(column)||
        (value!==null&&!['number','string','boolean'].includes(typeof value))))
        throw new Error('value outside column allowlist');
      let changed:Row[];
      if(op.action==='delete')
        changed=await q(`DELETE FROM ${relation} WHERE ${key}=$1 RETURNING ${key}`,[op.target.key]);
      else if(op.action==='create') {
        const columns=[key,...entries.map(([column])=>ident(column))].join(', ');
        const values=['$1',...entries.map((_,i)=>'$'+(i+2))].join(', ');
        changed=await q(`INSERT INTO ${relation}(${columns}) VALUES(${values}) RETURNING ${key}`,
          [op.target.key,...entries.map(([,value])=>value)]);
      } else {
        if(!entries.length) throw new Error('update has no fields');
        const changes=entries.map(([column],i)=>ident(column)+'=$'+(i+2)).join(', ');
        changed=await q(`UPDATE ${relation} SET ${changes} WHERE ${key}=$1 RETURNING ${key}`,
          [op.target.key,...entries.map(([,value])=>value)]);
      }
      if(changed.length!==1) throw new Error('mutation did not affect exactly one row');
      // Compensation (ADR-0394): the inverse write, valid only while the row still holds this change.
      const after=op.action==='delete'?null:await this.row(q,op);
      const restore=(columns:string[])=>Object.fromEntries(columns.map(column=>[column,before![column]]));
      const undo=op.action==='create'?{action:'delete',values:{}}
        :op.action==='delete'?{action:'create',values:restore(t.columns)}
        :{action:'update',values:restore(entries.map(([column])=>column))};
      fence?.();
      return {status:'applied',receipt:id,undo:{action:undo.action,expected:digest(after),effect:{values:undo.values}}};
    });
  }
  async reconcile(op:Operation,id:string):Promise<Outcome> {
    this.scope(op);
    const management=['manage_roles','ddl'].includes(op.action);
    if(management) this.admin(op);
    else if(!['create','update','delete'].includes(op.action)) return uncertain();
    const rows=await this.bound(management?this.management!:this.session,true,q=>q(`SELECT operation_id FROM ${this.journal} WHERE operation_id=$1`,[id]));
    return rows.length===1?{status:'applied',receipt:id}:uncertain();
  }
}

// ---- identity resolution ---------------------------------------------------------------------
// The profile's `postgresql.connection` names a device connection (`device.yaml` connections: a
// `wincred:` or `folder:` reference) whose secret is a connection URI,
// postgresql://USER:PASSWORD@HOST[:PORT]/DATABASE. It is resolved for every session, so rotation or
// removal takes effect at once; the URI never reaches configuration, events, argv or error messages.
// The driver is injected (node-postgres `Client` or compatible); this product ships none.
export type DriverClient = {connect():Promise<unknown>; query(sql:string,values?:unknown[]):Promise<{rows:Row[]}>; end():Promise<unknown>};
export type Driver = new (config:{host:string;port:number;user:string;password:string;database:string;
  connectionTimeoutMillis:number;application_name:string}) => DriverClient;
export function connectionConfig(uri:string) {
  let url:URL;
  try { url=new URL(uri); } catch { throw new Error('invalid PostgreSQL connection credential'); }
  if(!['postgres:','postgresql:'].includes(url.protocol)||!url.hostname||!url.username||!url.password||url.search||url.hash)
    throw new Error('invalid PostgreSQL connection credential');
  const database=decodeURIComponent(url.pathname.replace(/^\//,''));
  const port=url.port?Number(url.port):5432;
  if(!database||database.includes('/')||!Number.isInteger(port)||port<1||port>65535) throw new Error('invalid PostgreSQL connection credential');
  return {host:url.hostname.replace(/^\[|\]$/g,''),port,user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),database};
}
export function credentialSession(profile:{device:Record<string,any>},connection:string,database:string,driver:Driver,
  sources?:CredentialSources):Session {
  return async (readOnly,work)=>{
    const secret=await resolveCredential(profile,connection,sources);
    const config=connectionConfig(secret.reveal());
    // The binding is the authority: a credential for another database is refused before connecting.
    if(config.database!==database) throw new Error('database binding mismatch');
    const client=new driver({...config,connectionTimeoutMillis:5000,application_name:'orkestra'});
    try { await client.connect(); }
    catch { try { await client.end(); } catch { /* not connected */ } throw new Error('PostgreSQL connection failed'); }
    let open=false;
    try {
      await client.query(readOnly?'BEGIN READ ONLY':'BEGIN'); open=true;
      const result=await work(async (sql,values)=>(await client.query(sql,values)).rows);
      await client.query('COMMIT'); open=false;
      return result;
    } catch(error) {
      if(open) { try { await client.query('ROLLBACK'); } catch { /* connection lost: the server rolls back */ } }
      throw error;
    } finally { try { await client.end(); } catch { /* already closed */ } }
  };
}
// Connector from a project profile: binding and identity come from configuration only. DDL and role
// changes need `management` (a separate owner connection name) and an administration allowlist.
export function postgresqlFromProfile(profile:{policy:Record<string,any>;device:Record<string,any>},driver:Driver,
  tables:Record<string,Table>,journal:string,options:{management?:string;administration?:Administration;sources?:CredentialSources}={}) {
  const pg=profile.policy?.postgresql??{};
  if(typeof pg.connection!=='string'||!pg.connection) throw new Error('postgresql.connection is not configured');
  const binding:Record<string,string>={};
  for(const key of ['server','database','schema','environment']) {
    if(typeof pg[key]!=='string'||!pg[key]) throw new Error('postgresql.'+key+' is not configured');
    binding[key]=pg[key];
  }
  const session=credentialSession(profile,pg.connection,binding.database,driver,options.sources);
  const management=options.management?credentialSession(profile,options.management,binding.database,driver,options.sources):undefined;
  return new PostgreSQL(session,binding,tables,journal,management,options.administration);
}

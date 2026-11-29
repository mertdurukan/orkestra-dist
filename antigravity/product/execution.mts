import { ACTIONS, branchMatches, loadProfile } from './policy.mts';
import { digest, Store, transaction } from './state.mts';

type ObjectData = Record<string, any>;
export type Operation = {task:string; service:string; action:string; target:ObjectData;
  expected:string; effect:ObjectData; nonce:string};
// `undo`: the connector's inverse of an applied write (ADR-0394); the executor keeps it as a compensating operation.
export type Outcome = {status:'applied'|'not_applied'|'uncertain'; receipt?:string; data?:unknown;
  undo?:{action:string; expected:string; effect:ObjectData}};
// Synchronous live-policy check. Transports call it after their last await and
// immediately before the remote effect; a transactional store calls it before commit.
export type Fence = () => void;
export class FenceDenied extends Error {}
export interface Connector {
  observe(operation: Operation): Promise<string>;
  send(operation: Operation, id: string, fence: Fence): Promise<Outcome>;
  reconcile(operation: Operation, id: string): Promise<Outcome>;
}
const TARGETS: Record<string,string[]> = {
  github:['repository'],jira:['site','project_key'],
  postgresql:['server','database','schema','environment'],
};
const READ = new Set(['read','inspect_roles']);
function identity(operation: Operation) {
  const {task,service,action,target,expected,effect,nonce}=operation;
  return digest({task,service,action,target,expected,effect,nonce});
}
function snapshot(operation: Operation): Operation {
  const result=JSON.parse(JSON.stringify(operation));
  if (!result.target || Array.isArray(result.target) || typeof result.target!=='object'
      || !result.effect || Array.isArray(result.effect) || typeof result.effect!=='object')
    throw new Error('invalid operation envelope');
  return result;
}
export class Executor {
  constructor(root:string,store:Store,connectors:Record<string, Connector>) {
    this.root=root;this.store=store;this.connectors=connectors;
  }
  root: string;
  store: Store;
  connectors: Record<string, Connector>;

  policy(operation: Operation) {
    const task=this.store.task(operation.task);
    const profile=loadProfile(this.root,task.project);
    const section=profile.policy[operation.service];
    if (!Object.hasOwn(TARGETS,operation.service) || !ACTIONS[operation.service].includes(operation.action))
      throw new Error('unsupported external operation');
    if (task.device_revision!==digest(profile.device)) throw new Error('device binding changed');
    for(const key of TARGETS[operation.service]) {
      const value=section?.[key];
      if (!value || task.targets[operation.service]?.[key]!==value || operation.target[key]!==value)
        throw new Error('external target outside pinned project');
    }
    return {task,profile,section};
  }
  authorize(operation: Operation, requireApproval: boolean) {
    const {task,profile,section}=this.policy(operation);
    if (task.status!=='open') throw new Error('task is not open');
    const rule=section.actions?.[operation.action]??'deny';
    const write=!READ.has(operation.action);
    if (rule==='deny') throw new Error('operation denied by policy');
    if (write && task.phase==='analysis') throw new Error('plan approval required before writes');
    if (write && (!operation.expected || !operation.nonce || !Object.keys(operation.effect).length))
      throw new Error('effect, precondition and operation nonce required');
    if (operation.service==='postgresql' && write && section.environment==='production' && profile.policy.mode!=='monitor')
      throw new Error('production writes unavailable');
    if (operation.action==='push') {
      const branch=operation.target.branch;
      if (typeof branch!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch)
          || branch.includes('..') || branch.includes('//') || operation.effect.force!==undefined
          || !/^[a-f0-9]{40,64}$/.test(operation.effect.commit??'')
          || !(section.allowed_push_branches??[]).some((pattern:string)=>branchMatches(pattern,branch)))
        throw new Error('invalid or unauthorized push target');
    }
    if (requireApproval && rule==='require_approval') {
      const row=this.store.db.prepare('SELECT revision FROM approvals WHERE id=?').get(identity(operation));
      if (row?.revision!==profile.revision) throw new Error('current approval required');
    }
    return profile.revision;
  }
  approve(input: Operation) {
    const operation=snapshot(input);
    return transaction(this.store.db,()=>{
      const revision=this.authorize(operation,false);
      const id=identity(operation);
      this.store.db.prepare('INSERT OR REPLACE INTO approvals VALUES(?,?)').run(id,revision);
      this.store.event(operation.task,'operation_approved',{id,revision});
      return id;
    });
  }
  record(operation: Operation,id:string,from:string,to:string,outcome?:Outcome) {
    return transaction(this.store.db,()=>{
      const receipt=outcome?.receipt && /^[A-Za-z0-9_-]{1,80}$/.test(outcome.receipt)
        ? outcome.receipt : null;
      const change=this.store.db.prepare('UPDATE operations SET status=?,receipt=? WHERE id=? AND status=?')
        .run(to,receipt,id,from);
      if (change.changes) this.store.event(operation.task,'operation_'+to,{id,receipt});
      // Kept in the same transaction as the applied status; a lost response (reconcile) has none.
      if (change.changes && to==='applied' && outcome?.undo) {
        const {action,expected,effect}=outcome.undo;
        const compensating:Operation={task:operation.task,service:operation.service,action,target:operation.target,
          expected,effect,nonce:'compensate:'+id};
        this.store.db.prepare('INSERT OR IGNORE INTO compensations VALUES(?,?)').run(id,JSON.stringify(compensating));
      }
      const row=this.store.db.prepare('SELECT status,receipt FROM operations WHERE id=?').get(id)!;
      return {id,status:row.status,receipt:row.receipt};
    });
  }
  // Quarantine is derived from the event log: the latest unfenced write of a service is newer than
  // its latest release.
  quarantined(service: string) {
    const last=(kind: string)=>Number(this.store.db.prepare(
      "SELECT MAX(seq) AS seq FROM events WHERE kind=? AND json_extract(data,'$.service')=?").get(kind,service)?.seq ?? 0);
    return last('operation_unfenced')>last('connector_released');
  }
  // Trusted host only (not an agent CLI command): after the connector is fixed.
  release(service: string) {
    const task=this.store.db.prepare("SELECT task FROM events WHERE kind='operation_unfenced' AND json_extract(data,'$.service')=? ORDER BY seq DESC LIMIT 1").get(service);
    if (!task) return false;
    transaction(this.store.db,()=>this.store.event(String(task.task),'connector_released',{service}));
    return true;
  }
  async execute(input: Operation): Promise<ObjectData> {
    const operation=snapshot(input);
    const id=identity(operation);
    const connector=this.connectors[operation.service];
    if (!connector) throw new Error('connector unavailable');
    if (!READ.has(operation.action) && this.quarantined(operation.service))
      throw new Error(operation.service+' connector quarantined: an earlier write skipped the dispatch fence');
    let intentCreated=false;
    try {
      const existing=transaction(this.store.db,()=>{
        const revision=this.authorize(operation,true);
        const previous=this.store.db.prepare('SELECT status,receipt FROM operations WHERE id=?').get(id);
        if (previous) return previous;
        this.store.db.prepare("INSERT INTO operations VALUES(?,?,'intent',?,NULL)")
          .run(id,operation.task,revision);
        this.store.event(operation.task,'operation_intent',{id});
        return null;
      });
      if(existing) return {id,...existing};
      intentCreated=true;
      if (!READ.has(operation.action) && await connector.observe(operation)!==operation.expected)
        return this.record(operation,id,'intent','not_applied');
      const dispatching=transaction(this.store.db,()=>{
        const revision=this.authorize(operation,true);
        const intent=this.store.db.prepare('SELECT status,revision FROM operations WHERE id=?').get(id);
        if (intent?.status!=='intent' || intent.revision!==revision) throw new Error('policy or intent changed before dispatch');
        this.store.db.prepare("UPDATE operations SET status='dispatching' WHERE id=?").run(id);
        this.store.event(operation.task,'operation_dispatching',{id});
        return true;
      });
      if(!dispatching) throw new Error('intent unavailable');
    } catch(error) {
      if(intentCreated) this.record(operation,id,'intent','not_applied');
      else transaction(this.store.db,()=> {
        this.store.task(operation.task);
        this.store.event(operation.task,'operation_denied',{id});
      });
      throw error;
    }
    let calls=0;
    let firstDenial:FenceDenied|undefined;
    const fence:Fence=()=>{
      calls++;
      try {
        transaction(this.store.db,()=>{
          const revision=this.authorize(operation,true);
          const row=this.store.db.prepare('SELECT status,revision FROM operations WHERE id=?').get(id);
          if (row?.status!=='dispatching' || row.revision!==revision)
            throw new Error('policy or intent changed at dispatch boundary');
        });
      } catch(error) {
        const denial=new FenceDenied(error instanceof Error ? error.message : 'dispatch boundary denied');
        if (calls===1) firstDenial=denial;
        throw denial;
      }
    };
    let outcome:Outcome;
    try {
      outcome=await connector.send(operation,id,fence);
      if (!['applied','not_applied','uncertain'].includes(outcome.status)) outcome={status:'uncertain'};
    } catch(error) {
      // Only a denial at the first boundary proves that nothing left this process.
      if (firstDenial && error===firstDenial) {
        this.record(operation,id,'dispatching','not_applied');
        throw error;
      }
      outcome={status:'uncertain'};
    }
    // A write that never called the fence skipped the last policy check before its effect: its own
    // result is not trusted (uncertain, so closure waits for reconciliation) and the connector is
    // quarantined for this project until the trusted host releases it.
    if (!READ.has(operation.action) && calls===0) {
      transaction(this.store.db,()=>this.store.event(operation.task,'operation_unfenced',{id,service:operation.service}));
      this.record(operation,id,'dispatching','uncertain');
      throw new Error('connector did not call the dispatch fence: outcome uncertain, '+operation.service+' connector quarantined');
    }
    // A failed result write leaves a durable dispatching row for reconciliation.
    const result=this.record(operation,id,'dispatching',outcome.status,outcome);
    return READ.has(operation.action) && outcome.status==='applied' ? {...result,data:outcome.data} : result;
  }
  // The compensating operation of an applied write: an ordinary operation, so it passes the same policy,
  // approval, precondition (the row still holds the change), fence and journal, and applies at most once.
  compensation(id: string): Operation {
    const row=this.store.db.prepare('SELECT operation FROM compensations WHERE id=?').get(id);
    if (!row) throw new Error('no compensation recorded for this operation');
    return JSON.parse(String(row.operation));
  }
  async reconcile(input: Operation) {
    const operation=snapshot(input);
    const id=identity(operation);
    const status=transaction(this.store.db,()=>{
      this.policy(operation);
      const row=this.store.db.prepare('SELECT status FROM operations WHERE id=?').get(id);
      if (!row || !['intent','dispatching','uncertain'].includes(String(row.status)))
        throw new Error('operation has no unresolved outcome');
      return String(row.status);
    });
    if (status==='intent') return this.record(operation,id,'intent','not_applied');
    const connector=this.connectors[operation.service];
    if (!connector) throw new Error('connector unavailable');
    const outcome=await connector.reconcile(operation,id);
    if (!['applied','not_applied'].includes(outcome.status)) return {id,status:'uncertain'};
    return this.record(operation,id,status,outcome.status,outcome);
  }
}

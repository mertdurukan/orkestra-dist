import { DatabaseSync } from 'node:sqlite';
import {availableParallelism, freemem} from 'node:os';
import {join} from 'node:path';
import {mkdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {digest, transaction} from './state.mts';

export type Job={id:string; depends:string[]; priority:number; resources:string[]; memory:number; enqueued:number};
export function readyJobs(jobs:Job[],done:Set<string>,now=Date.now()) {
  const byId=new Map(jobs.map(job=>[job.id,job]));
  if(byId.size!==jobs.length) throw new Error('duplicate job id');
  const dependents=new Map<string,Job[]>();
  for(const job of jobs) for(const dependency of job.depends) {
    if(!byId.has(dependency)&&!done.has(dependency)) throw new Error('unknown dependency');
    const successors=dependents.get(dependency)??[];
    successors.push(job);
    dependents.set(dependency,successors);
  }
  const lengths=new Map<string,number>();
  const visiting=new Set<string>();
  function depth(id:string):number {
    const known=lengths.get(id);
    if(known!==undefined) return known;
    if(visiting.has(id)) throw new Error('dependency cycle');
    visiting.add(id);
    const result=1+Math.max(0,...(dependents.get(id)??[]).map(job=>depth(job.id)));
    visiting.delete(id);lengths.set(id,result);
    return result;
  }
  for(const {id} of jobs) depth(id);
  const priority=(job:Job)=>job.priority+Math.max(0,Math.floor((now-job.enqueued)/300000));
  return jobs.filter(job=>!done.has(job.id)&&job.depends.every(item=>done.has(item)))
    .sort((a,b)=>priority(b)-priority(a)||depth(b.id)-depth(a.id)||
      (dependents.get(b.id)?.length??0)-(dependents.get(a.id)?.length??0)||a.id.localeCompare(b.id));
}
export class Resources {
  db:DatabaseSync;
  limit=Number.POSITIVE_INFINITY;
  rate=0;
  constructor(root:string) {
    const folder=join(root,'state');
    mkdirSync(folder,{recursive:true});
    this.db=new DatabaseSync(join(folder,'resource-v1.sqlite3'));
    this.db.exec('PRAGMA busy_timeout=15000; CREATE TABLE IF NOT EXISTS claims(resource TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL)');
  }
  close(){this.db.close();}
  claim(owner:string,resources:string[]) {
    const keys=new Set(resources.length?resources.map(value=>digest(value)):['*']);
    return transaction(this.db,()=>{
      const active=this.db.prepare('SELECT resource FROM claims').all();
      if (active.some(row=>row.resource==='*'||keys.has(String(row.resource)))||(active.length&&keys.has('*'))) return false;
      const insert=this.db.prepare('INSERT INTO claims VALUES(?,?,?)');
      for(const key of keys) insert.run(key,owner,process.pid);
      return true;
    });
  }
  release(owner:string){this.db.prepare('DELETE FROM claims WHERE owner=? AND pid=?').run(owner,process.pid);}
  inspect() {
    return this.db.prepare('SELECT DISTINCT owner,pid FROM claims').all().map(row=>{
      try {process.kill(Number(row.pid),0);return {...row,health:'pid_present'};}
      catch(error) {return {...row,health:(error as NodeJS.ErrnoException).code==='ESRCH'?'pid_missing':'unknown'};}
    });
  }
}
export type Budget={workers:number; memory:number};
// No artificial ceiling: free memory is measured again before every launch, and concurrency is
// lowered only when the completion rate of a wave falls below the previous wave's.
export function measureBudget():Budget {return {workers:Number.POSITIVE_INFINITY,memory:freemem()};}
export async function runReady<T>(jobs:Job[],done:Set<string>,resources:Resources,execute:(job:Job)=>Promise<T>,
  budget:Budget|(()=>Budget)=measureBudget) {
  const measure=typeof budget==='function' ? budget : ()=>budget;
  const fixed=typeof budget!=='function';
  let used=0;
  const started=performance.now();
  const running:{id:string; owner:string; result:Promise<T>}[]=[];
  for(const job of readyJobs(jobs,done)) {
    const current=measure();
    const workers=fixed ? current.workers : Math.min(current.workers,resources.limit);
    if(running.length>=workers) break;
    const memory=fixed ? current.memory-used : current.memory;
    if(!Number.isFinite(job.memory)||job.memory<=0||job.memory>memory) continue;
    const owner=randomUUID();
    if(!resources.claim(owner,job.resources)) continue;
    used+=job.memory;
    running.push({id:job.id,owner,result:Promise.resolve().then(()=>execute(job)).finally(()=>resources.release(owner))});
  }
  const results=await Promise.allSettled(running.map(item=>item.result));
  const rate=running.length/Math.max(1,performance.now()-started);
  if(!fixed && running.length>1 && rate<resources.rate) resources.limit=running.length-1;
  resources.rate=rate;
  return Object.fromEntries(running.map((item,i)=>[item.id,results[i]]));
}
// Work-conserving run (P09 load measurement, 27.11.2026): `runReady` waits for a whole wave, so a job
// that waits on a shared resource starts only after the slowest job of the wave. Here a freed slot,
// resource or dependency starts the next ready job at once. Concurrency is capped at the logical CPU
// count (no oversubscription); memory is the budget measured at start minus running estimates.
export async function runAll<T>(jobs:Job[],done:Set<string>,resources:Resources,execute:(job:Job)=>Promise<T>,
  budget:()=>Budget=measureBudget,cap=availableParallelism()) {
  const results:Record<string,PromiseSettledResult<T>>={};
  const running=new Map<string,Promise<void>>();
  const start=budget().memory;
  let used=0;
  for(;;) {
    for(const job of readyJobs(jobs,done)) {
      if(running.size>=Math.min(cap,budget().workers)) break;
      if(running.has(job.id)) continue;
      if(!Number.isFinite(job.memory)||job.memory<=0||job.memory>Math.min(budget().memory,start-used)) continue;
      const owner=randomUUID();
      if(!resources.claim(owner,job.resources)) continue;
      used+=job.memory;
      running.set(job.id,Promise.resolve().then(()=>execute(job)).then(
        value=>{results[job.id]={status:'fulfilled',value};},
        reason=>{results[job.id]={status:'rejected',reason};}).finally(()=>{
        resources.release(owner);used-=job.memory;running.delete(job.id);done.add(job.id);}));
    }
    if(!running.size) return results;
    await Promise.race(running.values());
  }
}
export async function repairOutput<T>(raw:string,validate:(value:unknown)=>T,repair:(raw:string)=>Promise<string>) {
  try {return validate(JSON.parse(raw));}
  catch {return validate(JSON.parse(await repair(raw)));}
}
export function chooseContinuation(options:{mode:'continue'|'compact'|'handoff'; tokens:number; seconds:number; verified:boolean}[],
  capacityRatio:number) {
  if (capacityRatio>=0.9) return 'manual_handoff';
  if (options.length!==3||new Set(options.map(row=>row.mode)).size!==3||
      options.some(row=>!row.verified||!Number.isFinite(row.tokens)||!Number.isFinite(row.seconds)||row.tokens<=0||row.seconds<=0))
    return 'continue';
  const baseline=options.find(row=>row.mode==='continue')!;
  const score=(row:(typeof options)[number])=>0.35*row.tokens/baseline.tokens+0.15*row.seconds/baseline.seconds;
  return options.filter(row=>row.tokens<=baseline.tokens*1.05 && row.seconds<=baseline.seconds*1.05)
    .sort((a,b)=>score(a)-score(b))[0]?.mode??'continue';
}

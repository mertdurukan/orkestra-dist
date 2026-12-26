import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute,relative,sep } from 'node:path';
import { promisify } from 'node:util';
import type {GitPush} from './services.mts';
import type {Fence,Outcome} from './execution.mts';

const exec=promisify(execFile);
function beneath(root:string,path:string) {
  const difference=relative(root,path);
  return difference!==''&&difference!=='..'&&!difference.startsWith('..'+sep)&&!isAbsolute(difference);
}
function ref(branch:string) {
  if(!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch)||branch.includes('..')||branch.includes('//')||
     branch.split('/').some(part=>part.endsWith('.lock')||part.startsWith('.')))
    throw new Error('invalid Git branch');
  return 'refs/heads/'+branch;
}
const commit=(value:string)=>/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

// The trusted test broker binds the executable and a dedicated bare repository.
// This transport has no network or worktree operations.
export class LocalGitRefs implements GitPush {
  private git:string;
  private bare:string;
  private repository:string;
  constructor(git:string,fixtureRoot:string,bare:string,repository:string) {
    if(!isAbsolute(git)||!isAbsolute(fixtureRoot)||!isAbsolute(bare)) throw new Error('absolute fixture paths required');
    this.git=realpathSync(git);this.bare=realpathSync(bare);this.repository=repository;
    if(!beneath(realpathSync(fixtureRoot),this.bare)) throw new Error('Git target outside fixture root');
  }
  private async run(args:string[]) {
    const env:Record<string,string>={GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_SYSTEM:'NUL',GIT_CONFIG_GLOBAL:'NUL',
      GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_OPTIONAL_LOCKS:'0',
      GIT_AUTHOR_NAME:'orkestra',GIT_AUTHOR_EMAIL:'orkestra@localhost',
      GIT_COMMITTER_NAME:'orkestra',GIT_COMMITTER_EMAIL:'orkestra@localhost'};
    if(process.env.SystemRoot) env.SystemRoot=process.env.SystemRoot;
    const result=await exec(this.git,['--git-dir='+this.bare,'-c','core.hooksPath=NUL',...args],
      {cwd:this.bare,env,timeout:10000,maxBuffer:65536,windowsHide:true});
    return result.stdout.trim();
  }
  private async verify(repository:string) {
    if(repository!==this.repository||await this.run(['rev-parse','--is-bare-repository'])!=='true')
      throw new Error('unexpected Git fixture repository');
  }
  async head(repository:string,branch:string) {
    await this.verify(repository);
    return this.run(['rev-parse','--verify',ref(branch)+'^{commit}']);
  }
  async compareAndPush(repository:string,branch:string,expected:string,next:string,fence?:Fence):Promise<Outcome> {
    if(!commit(expected)||!commit(next)) throw new Error('full Git commit hashes required');
    // A refused precondition also passes the fence: the executor trusts no write result that skipped it,
    // so a stale head or a non fast-forward commit would otherwise quarantine the connector (P06 live 27.11.2026).
    let holds=await this.head(repository,branch)===expected;
    if(holds) try {await this.run(['merge-base','--is-ancestor',expected,next]);}
    catch(error) {
      if((error as {code?:number}).code!==1) throw error;
      holds=false;
    }
    fence?.();
    if(!holds) return {status:'not_applied'};
    try {await this.run(['update-ref',ref(branch),next,expected]);}
    catch {return {status:'uncertain'};}
    return {status:'applied',receipt:next};
  }
  private async ancestor(older:string,newer:string) {
    try {await this.run(['merge-base','--is-ancestor',older,newer]);return true;}
    catch(error) {if((error as {code?:number}).code===1) return false; throw error;}
  }
  // Worktree-free merge of a branch onto a base commit; the result is not referenced until compareAndPush.
  async mergeCommit(repository:string,base:string,branch:string):Promise<{status:'contained'|'fast_forward'|'merged'|'conflict'; commit?:string; tip:string}> {
    if(!commit(base)) throw new Error('full Git commit hashes required');
    const tip=await this.head(repository,branch);
    if(await this.ancestor(tip,base)) return {status:'contained',commit:base,tip};
    if(await this.ancestor(base,tip)) return {status:'fast_forward',commit:tip,tip};
    let tree:string;
    try {tree=(await this.run(['merge-tree','--write-tree','--no-messages',base,tip])).split('\n')[0];}
    catch(error) {if((error as {code?:number}).code===1) return {status:'conflict',tip}; throw error;}
    return {status:'merged',commit:await this.run(['commit-tree',tree,'-p',base,'-p',tip,'-m','Merge '+branch]),tip};
  }
  async changedFiles(repository:string,from:string,to:string) {
    await this.verify(repository);
    if(!commit(from)||!commit(to)) throw new Error('full Git commit hashes required');
    const out=await this.run(['diff','--name-only','--no-renames',from,to]);
    return out?out.split('\n'):[];
  }
  // Moves refs/heads/<branch> to refs/arsiv/<scope>/<branch>; the commit is kept, nothing is deleted.
  async archiveBranch(repository:string,branch:string,scope:string,expected:string) {
    if(!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(scope)||!commit(expected)) throw new Error('invalid archive request');
    await this.verify(repository);
    const target='refs/arsiv/'+scope+'/'+ref(branch).slice('refs/heads/'.length);
    await this.run(['update-ref',target,expected,'']);
    await this.run(['update-ref','-d',ref(branch),expected]);
    return target;
  }
}


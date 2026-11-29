import {digest} from './state.mts';
import {Secret,resolveCredential} from './policy.mts';
import type {CredentialSources} from './policy.mts';
import type {Connector, Fence, Operation, Outcome} from './execution.mts';
type Data = Record<string, any>;
export type Request = (method:string,path:string,body?:Data,fence?:Fence)=>Promise<Data>;

const uncertain = ():Outcome => ({status:'uncertain'});
const applied = (receipt?:string):Outcome => ({status:'applied',receipt});
function positive(value: unknown) {
  if (!Number.isSafeInteger(value)||Number(value)<=0) throw new Error('invalid numeric target');
  return String(value);
}
function text(value: unknown,limit:number) {
  if(typeof value!=='string'||!value.trim()||value.length>limit) throw new Error('invalid operation text');
  return value;
}
function branch(value: unknown) {
  if (typeof value!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(value)||value.includes('..'))
    throw new Error('invalid branch name');
  return value;
}
function marker(id:string) {return 'orkestra-'+id;}
function adf(value:string) {return {type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:value}]}]};}

export class Jira implements Connector {
  request:Request; site:string; project:string; issueType:string;
  constructor(request:Request,site:string,project:string,issueType:string) {
    if (!/^[A-Z][A-Z0-9]*$/.test(project)||!/^\d+$/.test(issueType)) throw new Error('invalid Jira binding');
    Object.assign(this,{request,site,project,issueType});
  }
  path(operation:Operation) {
    if(operation.target.site!==this.site||operation.target.project_key!==this.project) throw new Error('Jira binding mismatch');
    const key=operation.target.issue;
    if (!new RegExp('^'+this.project+'-[1-9][0-9]*$').test(key)) throw new Error('Jira issue outside project');
    return '/rest/api/3/issue/'+key;
  }
  async observe(op:Operation) {
    if(op.target.site!==this.site||op.target.project_key!==this.project) throw new Error('Jira binding mismatch');
    if(op.action==='issue_create') {
      const remote=await this.request('GET','/rest/api/3/project/'+this.project);
      if(remote.key!==this.project||!remote.id) throw new Error('unexpected Jira project');
      return digest({id:remote.id,type:this.issueType});
    }
    const remote=await this.request('GET',this.path(op)+'?fields=project,updated,status,summary');
    if(remote.fields?.project?.key!==this.project||!remote.fields?.updated) throw new Error('unexpected Jira issue');
    return digest({id:remote.id,updated:remote.fields.updated});
  }
  async send(op:Operation,id:string,fence?:Fence) {
    if(op.target.site!==this.site||op.target.project_key!==this.project) throw new Error('Jira binding mismatch');
    if(op.action==='issue_create') {
      const result=await this.request('POST','/rest/api/3/issue',{fields:{project:{key:this.project},
        issuetype:{id:this.issueType},summary:text(op.effect.summary,200),labels:[marker(id)]}},fence);
      if (!new RegExp('^'+this.project+'-[1-9][0-9]*$').test(result.key)) return uncertain();
      return applied(result.key);
    }
    const path=this.path(op);
    if(op.action==='read') {return {...applied(op.target.issue),data:await this.request('GET',path,undefined,fence)};}
    if(op.action==='issue_edit') {
      await this.request('PUT',path,{fields:{summary:text(op.effect.summary,200)}},fence);
    } else if(op.action==='issue_transition') {
      await this.request('POST',path+'/transitions',{transition:{id:positive(op.effect.transition)}},fence);
    } else if(op.action==='issue_comment') {
      const result=await this.request('POST',path+'/comment',
        {body:adf(text(op.effect.body,12000)),properties:[{key:'orkestra-operation',value:{id}}]},fence);
      return applied(positive(Number(result.id)));
    } else throw new Error('unsupported Jira action');
    return applied(op.target.issue);
  }
  async reconcile(op:Operation,id:string) {
    if(op.target.site!==this.site||op.target.project_key!==this.project) throw new Error('Jira binding mismatch');
    if(op.action==='issue_comment') return this.reconcileComment(op,id);
    if(op.action==='issue_transition') {
      const want=op.effect.status;
      if(typeof want!=='string'||!want) return uncertain();
      const remote=await this.request('GET',this.path(op)+'?fields=status');
      return remote.fields?.status?.name===want ? applied(op.target.issue) : uncertain();
    }
    if(op.action!=='issue_create') return uncertain();
    const result=await this.request('POST','/rest/api/3/search/jql',{
      jql:`project = "${this.project}" AND labels = "${marker(id)}"`, maxResults:2, fields:['project']});
    const [issue]=result.issues??[];
    if(result.isLast===true && !result.nextPageToken && result.issues?.length===1 &&
       issue.fields?.project?.key===this.project && new RegExp('^'+this.project+'-[1-9][0-9]*$').test(issue.key))
      return applied(issue.key);
    return uncertain();
  }
  async reconcileComment(op:Operation,id:string):Promise<Outcome> {
    const base=this.path(op)+'/comment?expand=properties';
    const matches:string[]=[];
    let startAt=0;
    for(let page=0;page<1000;page++) {
      const result=await this.request('GET',`${base}&startAt=${startAt}&maxResults=100`);
      const comments=result.comments;
      if(!Array.isArray(comments)||!Number.isSafeInteger(result.total)) return uncertain();
      for(const c of comments)
        if(Array.isArray(c.properties)&&c.properties.some((p:Data)=>p?.key==='orkestra-operation'&&p.value?.id===id))
          matches.push(String(c.id));
      startAt+=comments.length;
      if(startAt>=result.total) {
        if(matches.length===1&&/^[1-9]\d*$/.test(matches[0])) return applied(matches[0]);
        return matches.length===0?{status:'not_applied'}:uncertain();
      }
      if(comments.length===0) return uncertain();
    }
    return uncertain();
  }
}

export interface GitPush {
  head(repository:string,branch:string):Promise<string>;
  // Must implement compare-and-set, reject non-fast-forward and validate the pinned remote.
  // fence runs after local checks and immediately before the ref update, also when a check refuses (not_applied).
  compareAndPush(repository:string,branch:string,expected:string,commit:string,fence?:Fence):Promise<Outcome>;
}

export class GitHub implements Connector {
  request:Request; repository:string; git?:GitPush;
  constructor(request:Request,repository:string,git?:GitPush) {
    if(!/^[\w.-]+\/[\w.-]+$/.test(repository)||repository.split('/').some(s=>s==='.'||s==='..'))
      throw new Error('invalid GitHub binding');
    Object.assign(this,{request,repository,git});
  }
  repo(op:Operation) {
    if(op.target.repository!==this.repository) throw new Error('GitHub binding mismatch');
    return '/repos/'+this.repository;
  }
  async observe(op:Operation) {
    const repo=this.repo(op);
    if(op.action==='push') {
      if(!this.git) throw new Error('compare-and-push transport unavailable');
      return this.git.head(this.repository,branch(op.target.branch));
    }
    if(op.action==='pr_create') {
      const head=await this.request('GET',repo+'/git/ref/heads/'+encodeURIComponent(branch(op.target.head)));
      const base=await this.request('GET',repo+'/git/ref/heads/'+encodeURIComponent(branch(op.target.base)));
      if(!head.object?.sha||!base.object?.sha) throw new Error('unexpected GitHub ref');
      return digest([head.object.sha,base.object.sha]);
    }
    const pr=await this.request('GET',repo+'/pulls/'+positive(op.target.pull));
    if(pr.base?.repo?.full_name?.toLowerCase()!==this.repository.toLowerCase()||!pr.head?.sha)
      throw new Error('unexpected pull request repository');
    return op.action==='pr_merge'?pr.head.sha:digest([pr.head.sha,pr.updated_at,pr.state]);
  }
  async send(op:Operation,id:string,fence?:Fence):Promise<Outcome> {
    const repo=this.repo(op);
    if(op.action==='push') {
      if(!this.git) throw new Error('compare-and-push transport unavailable');
      return this.git.compareAndPush(this.repository,branch(op.target.branch),op.expected,op.effect.commit,fence);
    }
    if(op.action==='pr_create') {
      const pr=await this.request('POST',repo+'/pulls',{head:branch(op.target.head),base:branch(op.target.base),
        title:text(op.effect.title,256),body:'<!-- '+marker(id)+' -->'},fence);
      return applied(positive(pr.number));
    }
    if(op.action==='read') {
      return {...applied(),data:await this.request('GET',op.target.pull===undefined?repo:repo+'/pulls/'+positive(op.target.pull),undefined,fence)};
    }
    const number=positive(op.target.pull);
    if(op.action==='pr_edit')
      await this.request('PATCH',repo+'/pulls/'+number,{title:text(op.effect.title,256)},fence);
    else if(op.action==='pr_close')
      await this.request('PATCH',repo+'/pulls/'+number,{state:'closed'},fence);
    else if(op.action==='pr_comment') {
      const result=await this.request('POST',repo+'/issues/'+number+'/comments',{
        body:text(op.effect.body,12000)+'\n<!-- '+marker(id)+' -->'},fence);
      return applied(positive(result.id));
    } else if(op.action==='pr_merge') {
      const result=await this.request('PUT',repo+'/pulls/'+number+'/merge',{sha:op.expected},fence);
      return result.merged===true?applied(number):uncertain();
    } else throw new Error('unsupported GitHub action');
    return applied(number);
  }
  async reconcile(op:Operation,id:string):Promise<Outcome> {
    this.repo(op);
    if(op.action==='push' && this.git && await this.git.head(this.repository,branch(op.target.branch))===op.effect.commit)
      return applied(op.effect.commit);
    const repo=this.repo(op);
    if(op.action==='pr_create') {
      const owner=this.repository.split('/')[0];
      const query=new URLSearchParams({state:'all',head:owner+':'+branch(op.target.head),
        base:branch(op.target.base),per_page:'100'});
      const result=await this.request('GET',repo+'/pulls?'+query);
      if(Array.isArray(result)&&result.length<100) {
        const matches=result.filter(pr=>pr.base?.repo?.full_name?.toLowerCase()===this.repository.toLowerCase()&&
          pr.body?.includes('<!-- '+marker(id)+' -->'));
        if(matches.length===1) return applied(positive(matches[0].number));
      }
    }
    // Absence from a list or current state cannot establish failure to apply.
    return uncertain();
  }
}

// Resolves the connection's credential reference on every request, so rotation or removal in the
// credential store takes effect at once. The header value stays a Secret until the request is built.
export function credentialAuthorization(profile:{device:Data},connection:string,scheme:'Bearer'|'Basic',
  sources?:CredentialSources):()=>Promise<Secret> {
  return async ()=>{
    const secret=await resolveCredential(profile,connection,sources);
    const value=scheme==='Basic' ? Buffer.from(secret.reveal(),'utf8').toString('base64') : secret.reveal();
    return new Secret(scheme+' '+value);
  };
}

export function httpsClient(origin:string, authorization:()=>Promise<string|Secret>):Request {
  const parsed=new URL(origin);
  if(parsed.protocol!=='https:'||parsed.pathname!=='/'||parsed.username||parsed.password||
     parsed.search||parsed.hash) throw new Error('invalid trusted service origin');
  return async (method,path,body,fence) => {
    if(!path.startsWith('/')||path.startsWith('//')||path.includes('\\')) throw new Error('invalid service path');
    const address=new URL(path,parsed);
    if(address.origin!==parsed.origin) throw new Error('service origin changed');
    const auth=await authorization();
    // Last await before the request leaves: re-check live policy here.
    fence?.();
    const header=auth instanceof Secret ? auth.reveal() : auth;
    // fetch quotes an invalid header value in its error message; refuse it here without echoing it.
    if (typeof header!=='string' || !/^[\x21-\x7e][\x20-\x7e]*$/.test(header)) throw new Error('invalid credential format');
    let response:Response;
    try {
      response=await fetch(address,{method,redirect:'error',signal:AbortSignal.timeout(10000),
        headers:{Authorization:header,Accept:'application/json','Content-Type':'application/json',
          'User-Agent':'Orkestra/1.1'},body:body===undefined?undefined:JSON.stringify(body)});
    } catch {
      throw new Error('service request failed');
    }
    if(!response.ok) throw new Error('service response unsuccessful');
    const payload=await response.text();
    return payload?JSON.parse(payload):{};
  };
}




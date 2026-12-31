import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { privateFile } from '../qualification/openclaw/entrypoint.mjs';
import { OctopService } from '../../packages/adapters/octop/service.ts';

// Limit setup to a newly created service. Never retry a mutation after a lost receipt.
export async function provisionOctop(run,containerId,options,root,model,key) {
  const {origin,token}=options;
  const signal=AbortSignal.timeout(60000);
  async function api(path,data,bearer,status=200,method=data?'POST':'GET') {
    const res=await fetch(origin+'/api'+path,{method,signal,redirect:'error',
      headers:{'content-type':'application/json',...(bearer?{authorization:'Bearer '+bearer}:{})},
      ...(data?{body:JSON.stringify(data)}:{})});
    if (res.status!==status) {
      await res.body?.cancel();
      throw Error('OCTOP_SETUP_REJECTED');
    }
    if (status!==204) return res.json();
  }
  try {
    if (await run('start',containerId)!==containerId) throw Error('START_UNCONFIRMED');
    for (;;) {
      try {if ((await api('/health')).ok===true) break;}
      catch (error) {if (!(error instanceof TypeError)) throw error;}
      await delay(250,undefined,{signal});
    }
    const setup=await api('/setup/status');
    if (setup.setup_required!==true) throw Error('OCTOP_ALREADY_INITIALIZED');
    if (!setup.database_bound) await api('/setup/database',{driver:'sqlite'});
    const password=privateFile(join(root,'home','octop-login.txt'),4096).trim();
    const {wizard_token}=await api('/setup/verify-password',{password});
    const adminPassword=randomBytes(48).toString('base64url');
    await writeFile(join(root,'octop-admin-password'),adminPassword,{flag:'wx',mode:0o600,flush:true});
    const {access_token:admin}=await api('/setup/initial-admin',
      {username:'harniqo-admin',password:adminPassword,locale:'en'},wizard_token,201);
    const files=options.outputApproval===true;
    if (files) {
      const {hitl}=await api('/admin/security',{hitl:{enabled:true,tools:'default',allowed_decisions:['approve','reject']}},admin,200,'PUT');
      if (!hitl?.enabled || hitl.tools!=='default' || JSON.stringify(hitl.allowed_decisions)!=='["approve","reject"]') {
        throw Error('OCTOP_APPROVAL_UNAVAILABLE');
      }
    }
    const provider='harniqo',username='harniqo-runner';
    await api('/admin/providers',{name:provider,kind:'openai',base_url:model.base_url,api_key:key,
      models:[{id:model.model,name:model.model,api_mode:'chat_completions'}]},admin,201);
    // Octop rejects host workspace policies in containers. The expert's
    // filesystem backend below owns the dedicated /data/workspace bind.
    const user=await api('/users',{username,password:token,role:'user',permissions:['tools'],max_agents:1},admin,201);
    const login=await api('/auth/login',{username,password:token});
    if (user.username!==username || login.user.id!==user.id || login.user.role==='admin') throw Error('OCTOP_USER_MISMATCH');
    const access=login.access_token;
    const agent=await api('/agents',{name:'Harniqo',default_model:provider+'/'+model.model,
      system_prompt:files?'Use only read_file for inputs and write_file for new approved outputs as instructed in the Harniqo workspace.':'Respond to user requests as text. Do not call tools.',max_iters:32,
      mcp_servers:[],knowledge_base_ids:[],skill_package_ids:[],is_shared:false,
      config:{backend:{type:'filesystem',root_dir:'/data/workspace'},workspace_dir:'/',memory:{memory_enabled:false}}},access,201);
    const profile={userId:user.id,username,provider,model:model.model,agentId:agent.agent_id};
    const service=new OctopService({...profile,...(files?{outputApproval:true}:{}),port:Number(new URL(origin).port),password:token});
    const prefix='/agents/'+profile.agentId;
    await api(prefix+'/workspace/file?path=.bootstrapped',{content:'harniqo'},access,200,'PUT');
    const {tools}=await api(prefix+'/tool-settings',undefined,access);
    const plugins=Object.create(null);
    for (const t of tools) if (t.source==='plugin') {
      const entry=plugins[t.plugin_id]??={enabled:false,tools:Object.create(null)};
      entry.tools[t.name]={enabled:false};
    }
    const disabled_builtin=tools.filter(t=>t.source==='builtin' && t.disableable && !(files && t.name==='write_file')).map(t=>t.name);
    await api(prefix+'/tool-settings',{disabled_builtin,plugins},access,200,'PUT');
    await api(prefix+'/reload',{},access,204);
    return {...profile,thread:await service.provision(signal)};
  } finally {
    await run('stop','--time','5',containerId);
    const state=await run('inspect','--format','{{.Id}} {{.State.Running}} {{.State.Pid}}',containerId);
    if (state!==containerId+' false 0') throw Error('STOP_UNCONFIRMED');
  }
}

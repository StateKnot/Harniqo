import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath, rename, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const name='harniqo_write_output';
const hash=value=>createHash('sha256').update(value).digest('hex');
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

function details(input) {
  const {attempt_id:attempt,filename,content}=input;
  if (Object.keys(input).length!==3 || typeof attempt!=='string' || !uuid.test(attempt)
    || typeof filename!=='string' || !filename || !filename.isWellFormed() || Buffer.byteLength(filename)>180
    || /[\p{Cc}\p{Cf}/\\:]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(filename)
    || typeof content!=='string' || !content.isWellFormed() || Buffer.byteLength(content)>2097152) throw Error('invalid_output');
  const tuple=[attempt,filename,'application/octet-stream',Buffer.byteLength(content),hash(content)];
  const encoded=Buffer.from(JSON.stringify(tuple)).toString('base64url');
  if (encoded.length>460) throw Error('output_name_too_long');
  return encoded;
}

// The runtime gives the same toolCallId to the hook and the tool. A missing
// hook, a timeout, changed arguments or a second invocation grants no write.
export function install(api,workspace) {
  const grants=new Map();
  api.on('before_tool_call',(event,ctx)=>{
    if (event.toolName!==name) return;
    try {
      const call=ctx.toolCallId??event.toolCallId;
      if (typeof call!=='string' || !call || call.length>256 || ctx.agentId!=='main'
        || (event.toolCallId && event.toolCallId!==call) || !ctx.sessionKey?.startsWith('agent:main:harniqo-')
        || !uuid.test(ctx.sessionKey.slice('agent:main:harniqo-'.length))) throw Error('invalid_context');
      const encoded=details(event.params);
      const run='run_'+event.params.attempt_id.replaceAll('-','');
      if ((ctx.runId??event.runId)!==run || (event.runId && event.runId!==run)) throw Error('invalid_attempt');
      const expires=Date.now()+45000;
      grants.delete(call);
      let settled=false;
      return {requireApproval:{pluginId:'harniqo-output',title:'Harniqo output',
        description:'harniqo.output.v1 '+encoded,severity:'warning',timeoutMs:45000,
        allowedDecisions:['allow-once','deny'],
        onResolution(decision) {
          if (settled) return;
          settled=true;
          if (decision!=='allow-once' || ctx.abortSignal?.aborted || Date.now()>=expires) return;
          for (const [id,g] of grants) if (g.expires<=Date.now()) grants.delete(id);
          if (grants.size<32) grants.set(call,{encoded,expires});
        }}};
    } catch { return {block:true,blockReason:'Invalid Harniqo output or execution identity.'}; }
  });
  api.registerTool({
    name,label:'Harniqo output',description:'Publish UTF-8 text as one downloadable file after user approval.',
    parameters:{type:'object',additionalProperties:false,required:['attempt_id','filename','content'],
      properties:{attempt_id:{type:'string'},filename:{type:'string'},content:{type:'string'}}},
    async execute(call,input,signal) {
      const grant=grants.get(call);
      grants.delete(call);
      if (!grant || grant.expires<=Date.now() || grant.encoded!==details(input)) throw Error('approval_required');
      const {attempt_id,filename,content}=input;
      const dir=join(workspace,'harniqo-run-'+attempt_id,'outputs');
      if (await realpath(dir)!==dir || !(await lstat(dir)).isDirectory()) throw Error('invalid_output_directory');
      signal?.throwIfAborted();
      const temp=join(workspace,'.harniqo-'+randomUUID());
      await writeFile(temp,content,{mode:0o600,flag:'wx',flush:true});
      try {
        signal?.throwIfAborted();
        if (Date.now()>=grant.expires) throw Error('approval_expired');
        await rename(temp,join(dir,filename));
      } catch (error) { await unlink(temp); throw error; }
      return {content:[{type:'text',text:'Output saved.'}],details:{saved:true}};
    },
  });
}

export default {id:'harniqo-output',name:'Harniqo output',register(api){install(api,'/data/workspace');}};

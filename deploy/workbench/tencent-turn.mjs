// Optional provider process for @tencent-ai/agent-harness 0.1.6. Run beside
// a pre-provisioned, dedicated Unix listener in the provider's sandbox.
import {lstatSync,readFileSync} from 'node:fs';
export function turn(ws,prompt) {
  return new Promise((resolve,reject)=>{
    let step=1,session,accepted=false,running=false,text='',size=0,done=false;
    const finish=ok=>{
      if (done) return;
      done=true;
      clearTimeout(timer);
      ws.terminate();
      if (ok && text.trim()) resolve(text);
      else reject(Error('unverified_harness_turn'));
    };
    const timer=setTimeout(()=>finish(false),105000);
    const send=(method,params,id)=>ws.send(JSON.stringify({jsonrpc:'2.0',method,params,id}));
    ws.once('error',()=>finish(false));
    ws.once('close',()=>finish(false));
    ws.once('open',()=>send('initialize',{protocolVersion:1,clientInfo:{name:'Harniqo',version:'1.0.0'},
      capabilities:{agent:{elicitation:{form:{},url:{}}}}},1));
    ws.on('message',raw=>{
      try {
        size+=raw.length;
        if(size>2097152) return finish(false);
        const m=JSON.parse(raw.toString());
        if (m.jsonrpc!=='2.0'||m.error) return finish(false);
        if (m.method && m.id!==undefined) {
          // No interactive approvals in the text-only plugin profile.
          ws.send(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'unsupported'}}));
          return finish(false);
        }
        if (!m.method) {
          if (m.id!==step || !Object.hasOwn(m,'result')) return finish(false);
          if (step===1) {
            if (m.result?.protocolVersion!==1) return finish(false);
            send('initialized',{});
            send('session/new',{cwd:process.cwd(),mcpServers:[]},++step);
          } else if (step===2) {
            session=m.result.sessionId;
            if (!session || typeof session!=='string') return finish(false);
            send('session/prompt',{sessionId:session,prompt:[{type:'text',text:prompt}]},++step);
          } else if (step===3) {accepted=true;step++;}
          else finish(false);
          return;
        }
        if (m.method!=='session/update' || !accepted) return;
        if (m.params.sessionId!==session) return finish(false);
        const u=m.params.update;
        if (u.sessionUpdate==='state_update') {
          if (u.state==='running') running=true;
          if (u.state==='requires_action') return finish(false);
          if (u.state==='idle') return finish(running && u.stopReason==='end_turn');
        } else if (running && u.sessionUpdate==='agent_message_chunk' && u.content?.type==='text') {
          if (typeof u.content.text!=='string') return finish(false);
          text+=u.content.text;
          if (Buffer.byteLength(text)>65536) finish(false);
        }
      } catch {finish(false);}
    });
  });
}
if (import.meta.main) {
  const {default:WebSocket}=await import('ws');
  const socket='/run/harniqo/agent-harness.sock';
  const stat=lstatSync(socket);
  if (!stat.isSocket() || stat.uid!==process.getuid?.() || stat.mode&0o077) throw Error('invalid_harness_socket');
  const prompt=readFileSync(0,'utf8');
  const ws=new WebSocket('ws+unix://'+socket+':/',{maxPayload:2097152,handshakeTimeout:5000});
  process.stdout.write(await turn(ws,prompt));
}

// Run *inside* a dedicated, non-root provider sandbox. The provider owns the
// binary, its working directory, egress and resource limits. No shell or RPC
// for modifying the server's argv, environment, cwd or credentials.
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {accessSync,constants,readFileSync,statSync} from 'node:fs';
import {delimiter,join} from 'node:path';
import {timingSafeEqual} from 'node:crypto';
import {processTokens,turnDigest} from '../../packages/adapters/plugin/protocol.ts';
import {privateFile} from '../qualification/openclaw/entrypoint.mjs';

// Check the sandbox's installed command without starting a turn. Never run
// arbitrary --help or --version actions on provider-owned programs.
export function requireProgram(name) {
  for (const dir of (process.env.PATH??'/usr/bin:/bin').split(delimiter)) {
    const file=join(dir,name);
    try {
      accessSync(file,constants.X_OK);
      if (statSync(file).isFile()) return;
    } catch { /* continue with the next PATH entry */ }
  }
  throw Error('missing_provider_program');
}

function checkCommand({file,args}) {
  requireProgram(file);
  if (file!=='node' && file!=='python3') return;
  try {
    accessSync(args[0],constants.R_OK);
    if (statSync(args[0]).isFile()) return;
  } catch { /* do not disclose the deployment path */ }
  throw Error('missing_provider_entrypoint');
}

export function invocation(profile,prompt) {
  if ((profile.format!==undefined && !['cline','kilo'].includes(profile.format))
    || !/^[a-z][a-z0-9-]*$/u.test(profile.id) || !Array.isArray(profile.argv)
    || !/^[a-z][a-z0-9-]*$/u.test(profile.argv[0]) || profile.argv.some(x=>typeof x!=='string')
    || profile.argv.filter(x=>x==='$prompt').length!==(profile.stdin===true?0:1)
    || typeof prompt!=='string' || !prompt.trim() || Buffer.byteLength(prompt)>65536 || prompt.includes('\0')) throw Error('invalid_turn');
  // A positional prompt must never be interpreted as an option, file or subcommand.
  const text=!profile.stdin && /^\s*[-@/]/u.test(prompt)?'User message\n'+prompt:prompt;
  return {file:profile.argv[0],args:profile.argv.slice(1).map(x=>x==='$prompt'?text:x),stdin:profile.stdin?text:''};
}

// These CLIs emit progress, usage and internal reasoning on stdout.
// Accept only a completed assistant reply. Never fall back to the raw stream.
export function finalReply(profile,stdout) {
  const output=stdout.trim();
  if (!output || output.includes('\x1b')) throw Error('invalid_cli_result');
  if (profile.format!=='cline' && profile.format!=='kilo') return output;
  const events=output.split(/\r?\n/u).map(line=>JSON.parse(line));
  const last=events.at(-1);
  if (events.some(e=>!e || typeof e.type!=='string' || e.type==='error')) throw Error('invalid_cli_result');
  if (profile.format==='cline') {
    if (last.type!=='run_result' || last.finishReason!=='completed'
      || typeof last.text!=='string' || !last.text.trim()) throw Error('invalid_cli_result');
    return last.text.trim();
  }
  if (last.type!=='step_finish') throw Error('invalid_cli_result');
  const start=events.findLastIndex(e=>e.type==='step_start');
  const parts=events.slice(start+1).filter(e=>e.type==='text').map(e=>e.part?.text);
  if (start<0 || parts.some(p=>typeof p!=='string') || !parts.join('').trim()) throw Error('invalid_cli_result');
  return parts.join('').trim();
}

class ClosedTurnError extends Error {}

export async function execute(profile,prompt) {
  const {file,args,stdin}=invocation(profile,prompt);
  // Only a provider-controlled Python bridge can opt in to this envelope.
  // A plain CLI answer that happens to be JSON is still plain text.
  const receipt=profile.sdkReceipt===true && file==='python3' && profile.stdin===true;
  if (receipt) args.push('--receipt-v1');
  return new Promise((resolve,reject)=>{
    const child=spawn(file,args,{shell:false,env:{...process.env,NO_COLOR:'1'},stdio:['pipe','pipe','ignore'],
      timeout:110000,killSignal:'SIGKILL'});
    const limit=profile.format||receipt?1024*1024:65536;
    const chunks=[];
    let size=0;
    child.stdin.on('error',()=>{});child.stdin.end(stdin);
    child.on('error',reject);
    child.stdout.on('data',data=>{
      size+=data.length;
      if (size>limit) child.kill('SIGKILL');
      else chunks.push(data);
    });
    child.once('close',(code,signal)=>{
      try {
        if (code!==0 || size>limit) throw Error('invalid_cli_result');
        const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
        const result=receipt?JSON.parse(raw):{output:raw};
        if (typeof result.output!=='string' || (!profile.format && Buffer.byteLength(result.output)>65536)) throw Error('invalid_cli_result');
        const output=finalReply(profile,result.output);
        if (Buffer.byteLength(output)>65536 || output.includes('\x1b')) throw Error('invalid_cli_result');
        resolve(receipt?{output,tokens:processTokens(result.tokens)}:output);
      } catch {
        // A daemon client can disconnect while the agent is still running.
        // Only a foreground owner with a normal exit can attest to failure.
        reject(profile.foreground===true && code!==null && signal===null
          ? new ClosedTurnError('invalid_cli_result') : Error('invalid_cli_result'));
      }
    });
  });
}

export function provider(profile,token,dispatch=execute) {
  if (!/^[!-~]{16,1024}$/u.test(token)) throw Error('invalid_provider_token');
  const expected=Buffer.from('Bearer '+token);
  const command=invocation(profile,'check');
  if (dispatch===execute) checkCommand(command);
  // Each provider is dedicated to one connector with one outstanding turn.
  // Keep its last reply until the next admission. Never store the prompt or
  // put results in the workspace controlled by the child.
  let last;
  const unresolved=()=>last?.status==='running' || last?.status==='unknown';
  const server=createServer(async(req,res)=>{
    const send=(status,data={})=>{
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(data));
    };
    const auth=Buffer.from(req.headers.authorization??'');
    if (auth.length!==expected.length || !timingSafeEqual(auth,expected)) return send(401);
    if (req.method==='GET' && req.url==='/health') return send(unresolved()?503:200,{protocol:'process-v1',driver:profile.id});
    if (req.method==='GET' && req.url==='/turns') {
      if (!last || last.run!==req.headers['idempotency-key'] || last.session!==req.headers['x-harniqo-session']
        || last.digest!==req.headers['x-harniqo-digest']) return send(404);
      return unresolved()?send(202):send(200,last);
    }
    if (req.method!=='POST' || req.url!=='/turns') return send(404);
    let body;
    try {
      const chunks=[];let size=0;
      for await (const chunk of req) {
        size+=chunk.length;if (size>131072) return send(413);
        chunks.push(chunk);
      }
      body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (Object.keys(body).sort().join(',')!=='driver,prompt,run,session' || body.driver!==profile.id
        || !/^run_[a-f0-9]{32}$/u.test(body.run) || body.run!==req.headers['idempotency-key']
        || typeof body.session!=='string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(body.session)) return send(400);
      invocation(profile,body.prompt);
    } catch {return send(400);}
    const {driver,run,session}=body;
    const digest=turnDigest(session,body.prompt);
    if (last?.run===run) {
      if (last.session!==session || last.digest!==digest) return send(409);
      return unresolved()?send(202):send(200,last);
    }
    if (unresolved()) return send(429);
    last={driver,run,session,digest,status:'running'};
    try {
      const reply=await dispatch(profile,body.prompt);
      const output=typeof reply==='string'?reply:reply.output;
      const tokens=processTokens(reply.tokens);
      if (output.includes(token) || (process.env.OPENAI_API_KEY && output.includes(process.env.OPENAI_API_KEY))) {
        throw new ClosedTurnError('sensitive');
      }
      last={...last,status:'completed',output,...(tokens && {tokens})};
    } catch (e) {
      if (!(e instanceof ClosedTurnError)) {
        last.status='unknown';
        return send(502);
      }
      last.status='failed';
    }
    send(200,last);
  });
  server.requestTimeout=15000;
  return server;
}

if (import.meta.main) {
  const [name,tokenFile,rawPort]=process.argv.slice(2);
  const port=Number(rawPort);
  if (!/^[a-z][a-z0-9-]*$/u.test(name??'') || !Number.isInteger(port) || port<10000 || port>10100 || port===10023
    || !process.getuid?.()) throw Error('invalid_sandbox_configuration');
  const profile=JSON.parse(readFileSync(new URL('./cli-profiles/'+name+'.json',import.meta.url),'utf8'));
  if (profile.id!==name || profile.argv.some(x=>x.includes('REPLACE'))) throw Error('provider_identity_mismatch');
  provider(profile,privateFile(tokenFile,1024).trim()).listen(port,'127.0.0.1');
}

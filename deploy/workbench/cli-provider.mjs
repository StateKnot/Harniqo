// Run *inside* a dedicated, non-root provider sandbox. The provider owns the
// binary, its working directory, egress and resource limits. No shell or RPC
// for modifying the server's argv, environment, cwd or credentials.
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {timingSafeEqual} from 'node:crypto';
import {privateFile} from '../qualification/openclaw/entrypoint.mjs';

export function invocation(profile,prompt) {
  if (!/^[a-z][a-z0-9-]*$/u.test(profile.id) || !Array.isArray(profile.argv)
    || !/^[a-z][a-z0-9-]*$/u.test(profile.argv[0]) || profile.argv.some(x=>typeof x!=='string')
    || profile.argv.filter(x=>x==='$prompt').length!==(profile.stdin===true?0:1)
    || typeof prompt!=='string' || !prompt.trim() || Buffer.byteLength(prompt)>65536 || prompt.includes('\0')) throw Error('invalid_turn');
  // A positional prompt must never be interpreted as an option, file or subcommand.
  const text=/^\s*[-@/]/u.test(prompt)?'User message\n'+prompt:prompt;
  return {file:profile.argv[0],args:profile.argv.slice(1).map(x=>x==='$prompt'?text:x),stdin:profile.stdin?text:''};
}

export async function execute(profile,prompt) {
  const {file,args,stdin}=invocation(profile,prompt);
  return new Promise((resolve,reject)=>{
    const child=spawn(file,args,{shell:false,env:{...process.env,NO_COLOR:'1'},stdio:['pipe','pipe','ignore'],
      timeout:110000,killSignal:'SIGKILL'});
    const chunks=[];
    let size=0;
    child.stdin.on('error',()=>{});child.stdin.end(stdin);
    child.on('error',reject);
    child.stdout.on('data',data=>{
      size+=data.length;
      if (size>65536) child.kill('SIGKILL');
      else chunks.push(data);
    });
    child.once('close',code=>{
      const output=Buffer.concat(chunks).toString('utf8').trim();
      if (code!==0 || !output || size>65536 || output.includes('\x1b')) reject(Error('invalid_cli_result'));
      else resolve(output);
    });
  });
}

export function provider(profile,token,dispatch=execute) {
  if (!/^[!-~]{16,1024}$/u.test(token)) throw Error('invalid_provider_token');
  const expected=Buffer.from('Bearer '+token);
  invocation(profile,'check');
  let busy=false;
  const server=createServer(async(req,res)=>{
    const send=(status,data={})=>{
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(data));
    };
    const auth=Buffer.from(req.headers.authorization??'');
    if (auth.length!==expected.length || !timingSafeEqual(auth,expected)) return send(401);
    if (req.method==='GET' && req.url==='/health') return send(busy?503:200);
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
        || !/^[a-f0-9-]{36}$/u.test(body.session)) return send(400);
      invocation(profile,body.prompt);
    } catch {return send(400);}
    if (busy) return send(429);
    busy=true;
    try {
      const output=await dispatch(profile,body.prompt);
      if (output.includes(token)) throw Error('sensitive');
      send(200,{output});
    } catch {send(502);}
    finally {busy=false;}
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

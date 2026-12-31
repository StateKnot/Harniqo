import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { checked, reject } from './model-stream.mjs';

export function install(target,base,model,refuse=reject) {
  const original=target.fetch;
  const endpoint=new URL(base);
  if (typeof original!=='function' || endpoint.protocol!=='https:' || !model) throw Error('invalid_guard_configuration');
  const path=endpoint.pathname.replace(/\/$/u,'')+'/chat/completions';
  target.fetch=async function guarded(input,init) {
    const url=new URL(input?.url??input);
    if (url.origin!==endpoint.origin || url.pathname.replace(/\/$/u,'')!==path) {
      return Reflect.apply(original,this,arguments);
    }
    const body=init?.body;
    if (init?.method?.toUpperCase()!=='POST' || typeof body!=='string' && !(body instanceof Uint8Array)) return refuse();
    const request=JSON.parse(typeof body==='string'?body:new TextDecoder('utf8',{fatal:true}).decode(body));
    if (request?.model!==model || request.stream!==true) return refuse();
    return checked(await original.call(this,input,{...init,redirect:'error'}),model,refuse);
  };
}

// The pinned gateway uses both the global fetch and its own undici installation.
if (process.env.HARNIQO_GUARD_BASE!==undefined) {
  // Gateway may remove the provider error string. Retain only an empty,
  // turn-scoped failure marker outside the agent's workspace.
  const refuse=()=>{
    const id=readFileSync('/data/evidence/model-turn','utf8');
    if (!/^run_[0-9a-f]{32}$/u.test(id)) throw Error('invalid_model_turn');
    try {writeFileSync('/data/evidence/rejected-'+id,'',{flag:'wx',mode:0o600,flush:true});}
    catch (error) {if (error.code!=='EEXIST') throw error;}
    return reject();
  };
  const undici=createRequire('/app/package.json')('undici/index.js');
  for (const target of [globalThis,undici]) install(target,process.env.HARNIQO_GUARD_BASE,process.env.HARNIQO_GUARD_MODEL,refuse);
}

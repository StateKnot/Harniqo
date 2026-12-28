import { createRequire } from 'node:module';
import { checked, reject } from './model-stream.mjs';

export function install(target,base,model) {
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
    if (init?.method?.toUpperCase()!=='POST' || typeof body!=='string' && !(body instanceof Uint8Array)) return reject();
    const request=JSON.parse(typeof body==='string'?body:new TextDecoder('utf8',{fatal:true}).decode(body));
    if (request?.model!==model || request.stream!==true) return reject();
    return checked(await original.call(this,input,{...init,redirect:'error'}),model);
  };
}

// The pinned gateway uses both the global fetch and its own undici installation.
if (process.env.HARNIQO_GUARD_BASE!==undefined) {
  const undici=createRequire('/app/package.json')('undici/index.js');
  for (const target of [globalThis,undici]) install(target,process.env.HARNIQO_GUARD_BASE,process.env.HARNIQO_GUARD_MODEL);
}

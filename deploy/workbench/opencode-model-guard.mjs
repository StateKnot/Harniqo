// Provider-side OpenCode 1.19.5 config hook. Server messages only retain
// the configured model. Check the original OpenAI-compatible wire format
// before any text or tool calls reach the SDK.
import { checked, reject } from './model-stream.mjs';

export default async function modelGuard(_input,{apiBase,model}) {
  const endpoint=new URL(apiBase);
  if (typeof model!=='string' || endpoint.protocol!=='https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(model)) throw Error('invalid_model_guard');
  return {async config(config) {
    const provider=config.provider?.harniqo;
    if (config.model!=='harniqo/'+model || config.enabled_providers?.length!==1 || config.enabled_providers[0]!=='harniqo'
      || provider?.npm!=='@ai-sdk/openai-compatible' || Object.keys(provider.models).length!==1 || !provider.models[model]
      || provider.options.baseURL!=='http://127.0.0.1:0') throw Error('invalid_model_guard');
    const original=provider.options.fetch??globalThis.fetch;
    const base=endpoint.href.replace(/\/$/u,'');
    provider.options.fetch=async (url,init)=>{
      if (String(url)!==base+'/chat/completions' || init?.method!=='POST' || typeof init.body!=='string') return reject();
      const request=JSON.parse(init.body);
      if (request.model!==model || request.stream!==true) return reject();
      return checked(await original(url,{...init,redirect:'error'}),model);
    };
    provider.name='Harniqo guarded OpenCode v1';
    provider.options.baseURL=base;
  }};
}

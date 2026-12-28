// Provider-side OpenCode 1.19.5 config hook. Server messages only retain
// the configured model. Check the original OpenAI-compatible wire format
// before any text or tool calls reach the SDK.
const reject=()=>Response.json({error:{message:'harniqo_model_mismatch',type:'model_mismatch'}},{status:422});

async function checked(response,model) {
  if (!response.ok) return response;
  const reader=response.body?.getReader();
  if (!reader) return reject();
  let size=0;
  // Bound retained memory even if the peer sends one byte per read.
  const buffer=Buffer.alloc(2*1024*1024);
  try {
    if (response.status!==200 || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='text/event-stream') return reject();
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      if (value.byteLength>buffer.length-size) return reject();
      buffer.set(value,size);
      size+=value.byteLength;
    }
    const bytes=buffer.subarray(0,size);
    return validateStream(bytes,model);
  } finally {
    await reader.cancel().catch(()=>{});
  }
}

function validateStream(bytes,model) {
  try {
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    let seen=false,finished=false,inEvent=false;
    for (const line of text.split(/\r\n|\n|\r/u)) {
      if (line==='') {inEvent=false;continue;}
      if (line.startsWith(':')) continue;
      if (finished || inEvent || !line.startsWith('data:')) return reject();
      inEvent=true;
      const data=line.slice(5).trim();
      if (data==='[DONE]') {finished=true;continue;}
      if (JSON.parse(data)?.model!==model) return reject();
      seen=true;
    }
    if (!seen || !finished) return reject();
    return new Response(bytes,{headers:{'content-type':'text/event-stream'}});
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return reject();
    throw error;
  }
}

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

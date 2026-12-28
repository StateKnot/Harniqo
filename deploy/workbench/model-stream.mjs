export const reject=()=>Response.json({error:{message:'harniqo_model_mismatch',type:'model_mismatch'}},{status:422});

export async function checked(response,model) {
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

import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:net';
import {once} from 'node:events';

function requireFrame(valid) {
  if (!valid) throw Error('invalid_grading_frame');
}

// Each socket belongs to one sealed template. Only accept connections while
// its signed launch is in progress. No template path comes from the wire.
export async function listenForGuests(slots, env=process.env) {
  const labels=env.LISTEN_FDNAMES?.split(':')??[];
  const servers=[];
  const expected=slots.flatMap(s=>['grade-'+s.resource_id,'console-'+s.resource_id]);
  if (Number(env.LISTEN_PID)!==process.pid || Number(env.LISTEN_FDS)!==expected.length ||
      labels.length!==expected.length || new Set(labels).size!==labels.length || expected.some(s=>!labels.includes(s)))
    throw Error('invalid_grading_sockets');
  const armed=new Map();
  const close=()=>{
    for (const channel of armed.values()) channel.close();
    for (const server of servers) server.close();
  };
  try {
    for (const slot of slots) {
      for (const name of ['grade','console']) {
        const server=createServer(socket=>{
          socket.on('error',()=>{});
          const channel=armed.get(slot.resource_id);
          if (!channel || channel[name]) {socket.destroy();return;}
          channel[name]=socket;
          if (name==='grade') channel.resolve(socket);
          else {
            let bytes=0;
            socket.on('data',chunk=>{
              bytes+=chunk.length;
              if (bytes>2*1024*1024) channel.close();
            });
          }
        });
        servers.push(server);
        server.listen({fd:3+labels.indexOf(name+'-'+slot.resource_id)});
        await once(server,'listening');
      }
    }
  } catch (error) {close();throw error;}
  return {
    close,
    arm(slot,signal) {
      const id=slot.resource_id;
      signal.throwIfAborted();
      if (armed.has(id)) throw Error('grading_slot_busy');
      const {promise,resolve}=Promise.withResolvers();
      const channel={resolve,promise,close(){
        signal.removeEventListener('abort',channel.close);
        armed.delete(id);
        channel.grade?.destroy();
        channel.console?.destroy();
        resolve(null);
      }};
      armed.set(id,channel);
      signal.addEventListener('abort',channel.close,{once:true});
      return channel;
    }
  };
}

export async function exchange(socket,slot,material,readArtifact,signal,prepare) {
  signal.throwIfAborted();
  requireFrame(socket && !socket.destroyed);
  const cancel=()=>socket.destroy();
  signal.addEventListener('abort',cancel,{once:true});
  const iter=socket[Symbol.asyncIterator]();
  let buffer=Buffer.alloc(0);
  async function take(n) {
    while (buffer.length<n) {
      const {value,done}=await iter.next();
      requireFrame(!done && buffer.length+value.length<=8228);
      buffer=Buffer.concat([buffer,value]);
    }
    const value=buffer.subarray(0,n);
    buffer=buffer.subarray(n);
    return value;
  }
  function send(bytes) {
    return new Promise((resolve,reject)=>socket.write(bytes,error=>error?reject(error):resolve()));
  }
  try {
    const nonce=randomBytes(32);
    const mac=(label,data=Buffer.alloc(0))=>createHmac('sha256',slot.key)
      .update('harniqo-grade-v1\0'+slot.resource_id+'\0').update(nonce).update(label).update(data).digest();
    await send(nonce);
    requireFrame(timingSafeEqual(await take(32),mac('guest')) && !buffer.length);
    const header=Buffer.from(JSON.stringify(prepare?await prepare():material));
    requireFrame(header.length<=4*1024*1024);
    const length=Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    await send(Buffer.concat([length,header,mac('input',header)]));
    if (material.artifact) {
      const hash=createHash('sha256');
      let total=0;
      const stream=await readArtifact();
      for await (const chunk of stream) {
        requireFrame((total+=chunk.length)<=material.artifact.size_bytes);
        hash.update(chunk);
        await send(chunk);
      }
      requireFrame(total===material.artifact.size_bytes && hash.digest('hex')===material.artifact.sha256);
    }
    await send(mac('end'));
    const size=(await take(4)).readUInt32BE();
    requireFrame(size>0 && size<=8192);
    const bytes=await take(size);
    requireFrame(timingSafeEqual(await take(32),mac('report',bytes)) && !buffer.length);
    return JSON.parse(bytes.toString('utf8'));
  } finally {
    signal.removeEventListener('abort',cancel);
    socket.destroy();
  }
}

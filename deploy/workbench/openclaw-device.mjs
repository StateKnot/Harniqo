import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { OpenClawAdapter } from '../../packages/adapters/openclaw/adapter.ts';

const failed=()=>Error('OPENCLAW_DEVICE_REJECTED');

// Every challenge starts a fresh instance of the same authenticated transport
// used at runtime. Only the enrollment container may retry startup-sidecars.
export async function enroll(options,input,output,signal) {
  let socket,handshake,buffer='',finished=false;
  const adapter=new OpenClawAdapter({...options,socket:()=>socket});
  const abort=()=>input.destroy(failed());
  signal.addEventListener('abort',abort,{once:true});
  try {
    signal.throwIfAborted();
    input.setEncoding('utf8');
    for await (const chunk of input) {
      buffer+=chunk;
      if (buffer.length>3*1024*1024) throw failed();
      while (buffer.includes('\n')) {
        const n=buffer.indexOf('\n'),line=buffer.slice(0,n);
        buffer=buffer.slice(n+1);
        const frame=JSON.parse(line);
        if (finished) throw failed();
        if (frame.type==='event' && frame.event==='connect.challenge') {
          if (socket) {
            socket.close();
            if (await handshake) throw failed();
          }
          socket=new EventTarget();
          let closed=false;
          socket.close=()=>{
            if (!closed) {
              closed=true;
              socket.dispatchEvent(new Event('close'));
            }
          };
          socket.send=data=>output.write(data+'\n');
          handshake=adapter.ready(signal).catch(()=>false);
        } else if (frame.type!=='res' || !handshake) throw failed();
        socket.dispatchEvent(new MessageEvent('message',{data:line}));
        if (frame.type==='res' && (!frame.ok || !options.outputApproval || frame.payload?.type!=='hello-ok')) {
          if (!await handshake) throw failed();
          finished=true;
          output.end();
        }
      }
    }
    if (buffer || !finished) throw failed();
    return adapter.deviceId;
  } finally {
    signal.removeEventListener('abort',abort);
    adapter.close();
  }
}

export async function pairOffline(args,options) {
  const signal=AbortSignal.timeout(75000);
  const child=spawn('/usr/bin/docker',['--host','unix:///var/run/docker.sock',...args],
    {signal,stdio:['pipe','pipe','ignore']});
  const exited=once(child,'close');
  child.stdin.on('error',()=>child.stdout.destroy(failed()));
  try {
    const [device,[code]]=await Promise.all([enroll(options,child.stdout,child.stdin,signal),exited]);
    if (code!==0) throw failed();
    return device;
  } finally {
    child.stdin.destroy();
    if (child.exitCode===null && child.signalCode===null) child.kill();
  }
}

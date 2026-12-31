import { createPrivateKey, generateKeyPairSync, randomUUID, X509Certificate } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { request } from 'node:https';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { inputSuffix } from '../../control-plane/workbench-connector/file-protocol.ts';
import { privateFile } from './state.mjs';

export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
export function transport(origin, trustedPlatformCa) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw Error('invalid_runner_origin');
  return async function post(path, body, { identity, token, signal, timeout=12000, binary=false, inputOffset=0, upload }={}) {
    const bytes = Buffer.from(JSON.stringify(body));
    const limit = path.endsWith('/complete') ? 12*1024*1024+8192 : path==='/runner/v1/events:batch' ? 512*1024 : 65536;
    if (!path.startsWith('/runner/v1/') || bytes.length > limit) throw Error('invalid_request');
    const options = { method:'POST', ca:trustedPlatformCa, cert:identity?.certificate_pem, key:identity?.key,
      minVersion:'TLSv1.2', rejectUnauthorized:true, agent:false, maxHeaderSize:8192,
      signal:AbortSignal.any([AbortSignal.timeout(timeout),...(signal ? [signal] : [])]),
      headers:upload ? {'content-type':'application/octet-stream','content-length':upload.byteSize,accept:'application/json',
        'x-harniqo-build-id':body.build_id,'x-harniqo-platform-epoch':body.binding.platform_epoch,
        'x-harniqo-lease-generation':String(body.binding.lease_generation)} : {'content-type':'application/json', accept:binary?'application/octet-stream':'application/json','content-length':bytes.length,
        ...(inputOffset ? {'x-harniqo-input-offset':String(inputOffset)} : {}),
        ...(token ? {authorization:'Bearer '+token} : {})} };
    return await new Promise((resolve,reject) => {
      const req = request(new URL(path,url),options,async res => {
        try {
          if (res.statusCode !== 200 && res.statusCode !== 201 && res.statusCode !== 204) {
            const error = Error('runner_http_' + res.statusCode);
            error.status = res.statusCode;
            throw error;
          }
          if (binary) {
            if (res.statusCode!==200 || res.headers['content-type']!=='application/octet-stream'
              || res.headers['content-encoding']) throw Error('invalid_input_stream');
            const echoed=res.headers['x-harniqo-input-offset'];
            if (echoed!==undefined && (!inputOffset || echoed!==String(inputOffset))) throw Error('invalid_input_offset');
            // Old control planes ignore the request header and send the full file.
            resolve(inputOffset && echoed===undefined ? inputSuffix(res,inputOffset) : res);
            return;
          }
          const pieces = [];
          let size = 0;
          for await (const piece of res) {
            size += piece.length;
            if (size > 2*1024*1024) throw Error('oversized_response');
            pieces.push(piece);
          }
          resolve(res.statusCode === 204 && size === 0 ? null : JSON.parse(Buffer.concat(pieces).toString('utf8')));
        } catch (error) { res.destroy(); reject(error); }
      });
      req.once('error',reject);
      if (upload) {
        upload.read(options.signal).then(source=>pipeline(source,req,{signal:options.signal}))
          .catch(error=>{req.destroy();reject(error);});
      } else req.end(bytes);
    });
  };
}
async function newRequest(directory) {
  const {privateKey} = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const key = privateKey.export({type:'pkcs8',format:'pem'});
  // OpenSSL needs a seekable key source on Linux. Unlink the empty inode before writing the key.
  const path = join(directory,'.csr-'+randomUUID());
  const handle = await open(path,'wx+',0o600);
  try {
    await unlink(path);
    const bytes=Buffer.from(key);
    if ((await handle.write(bytes,0,bytes.length,0)).bytesWritten!==bytes.length) throw Error('key_write_failed');
    const result = spawnSync('/usr/bin/openssl',['req','-new','-sha256','-key','/dev/fd/3','-subj','/CN=Harniqo Runner'],
      {stdio:['ignore','pipe','pipe',handle.fd],encoding:'utf8',timeout:5000,maxBuffer:16384,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'}});
    if (result.status !== 0) throw Error('runner_csr_creation_failed');
    return { request_id:randomUUID(), key, csr_pem:result.stdout };
  } finally { await handle.close(); }
}
export async function ensureIdentity(state, post, tokenFile, signal, clock=Date.now) {
  const current = state.value('identity');
  let pending = state.value('certificate_request');
  if (!pending && current && Date.parse(current.expires_at)-clock() > 4*3600_000) return current;
  if (!pending) { pending=await newRequest(state.directory); state.save('certificate_request',pending); }
  const token = current ? undefined : (await privateFile(tokenFile,256)).trim();
  if (!current && !/^[A-Za-z0-9_-]{43}$/u.test(token)) throw Error('invalid_enrollment_token');
  const reply = await post(current ? '/runner/v1/certificates:rotate' : '/runner/v1/enrollments',
    {request_id:pending.request_id,csr_pem:pending.csr_pem},{identity:current,token,signal});
  if (!uuid.test(reply?.runner_id) || (current && current.runner_id !== reply.runner_id)) throw Error('unexpected_runner_identity');
  const cert = new X509Certificate(reply.certificate_pem);
  if (!cert.checkPrivateKey(createPrivateKey(pending.key)) || cert.subject !== 'CN='+reply.runner_id || cert.ca
      || cert.keyUsage?.join() !== '1.3.6.1.5.5.7.3.2' || Date.parse(cert.validFrom)>clock()
      || !Number.isFinite(Date.parse(reply.expires_at)) || Date.parse(reply.expires_at)<=clock()
      || Math.abs(Date.parse(cert.validTo)-Date.parse(reply.expires_at))>=1000) throw Error('invalid_runner_certificate');
  const identity = {runner_id:reply.runner_id, certificate_pem:reply.certificate_pem, expires_at:reply.expires_at,key:pending.key};
  state.tx(() => { state.save('identity',identity); state.save('certificate_request',null); });
  return identity;
}

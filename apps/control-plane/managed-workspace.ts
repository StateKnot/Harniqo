// Only the broker writes target.json. The model gateway independently reports
// readiness for its exact bytes. Neither file can supply paths or credentials.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isIPv4 } from 'node:net';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const digest = /^[0-9a-f]{64}$/u;
const port = (v:number) => Number.isInteger(v) && v>=10000 && v<=10100 && v!==10023;
type Slot = {
  networkId:string; resourceId:string; runnerId:string; workspaceId:string; runtimeInstanceId:string;
  organizationId:string; projectId:string; platformEpoch:string; executionTargetId:string;
  configurationSha256:string; brokerConfigurationSha256:string; templateId:string;
  endpointRef:string; secretRef:string; modelPath:string; modelKeySha256:string; guestCertificate:string;
  controllerSha256:string; gatewayCaSha256:string;
  network:{guest_ip:string; gateway_ip:string; connector_port:number; model_port:number};
};

async function sharedDirectory(directory:string,uid:number) {
  if (!Number.isSafeInteger(uid) || uid<1 || !isAbsolute(directory) || await realpath(directory)!==directory)
    throw Error('invalid_slot_directory');
  const owner=await lstat(directory);
  if (!owner.isDirectory() || owner.uid!==uid || (owner.mode & 0o777)!==0o750) throw Error('invalid_slot_directory');
  return owner.gid;
}

async function projection(path:string,uid:number) {
  const gid=await sharedDirectory(dirname(path),uid);
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=await file.stat();
    if (!st.isFile() || st.uid!==uid || st.gid!==gid || st.nlink!==1 || (st.mode&0o777)!==0o640 || !st.size || st.size>16384)
      throw Error('invalid_slot_file');
    return {data:await file.readFile('utf8'),modified:Math.floor(st.mtimeMs)};
  } finally { await file.close(); }
}

export async function readManagedSlot(directory:string, brokerUid:number) {
  const {data}=await projection(join(directory,'target.json'),brokerUid).catch((e:NodeJS.ErrnoException)=>{
    if (e.code==='ENOENT') return {data:''};
    throw e;
  });
  if (!data) return;
  const record=JSON.parse(data) as Slot;
  const {network:n}=record;
  if (![record.networkId,record.resourceId,record.runnerId,record.workspaceId,record.runtimeInstanceId,
    record.organizationId,record.projectId,record.platformEpoch,record.executionTargetId,record.endpointRef,record.secretRef]
      .every(v=>typeof v==='string' && uuid.test(v)) ||
    ![record.configurationSha256,record.brokerConfigurationSha256,record.modelKeySha256,record.controllerSha256,record.gatewayCaSha256].every(v=>typeof v==='string' && digest.test(v)) ||
    record.templateId!=='managed-'+record.resourceId || typeof record.guestCertificate!=='string' ||
    !/^\/(?:[a-zA-Z0-9_-]+\/)*v1$/u.test(record.modelPath) || !isIPv4(n.guest_ip) || !isIPv4(n.gateway_ip) ||
    !port(n.connector_port) || !port(n.model_port)) throw Error('invalid_slot_record');
  return {record,hash:createHash('sha256').update(data).digest('hex')};
}

export async function gatewayReady(path:string,uid:number,hash:string) {
  try {
    const {data,modified}=await projection(path,uid);
    const age=Date.now()-modified;
    return data===hash && age>=0 && age<12000;
  } catch { return false; }
}

export async function acknowledgeSlot(path:string,hash?:string) {
  const gid=await sharedDirectory(dirname(path),process.getuid!());
  if (!hash) {
    await unlink(path).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT') throw e;});
    return;
  }
  const tmp=path+'.'+randomUUID();
  const file=await open(tmp,'wx',0o600);
  try {
    try {
      await file.writeFile(hash);
      await file.chown(process.getuid!(),gid);
      await file.chmod(0o640);
    } finally { await file.close(); }
    await rename(tmp,path);
  } finally { await unlink(tmp).catch(()=>{}); }
}

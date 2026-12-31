import { execFile } from 'node:child_process';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { chmod, link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readServiceFile } from '../../apps/control-plane/runner-registration/authority.ts';
import { privateDirectory, privateJson } from '../workbench/managed-host.mjs';
import { guestPlan } from './workspace-guest.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');

// Seed only a slot's server identity and restricted model capability. Never
// serialize an operator profile, host paths, controller keys or provider tokens.
export async function seedInputs(source,networkId) {
  await privateDirectory(source);
  const spec=await privateJson(join(source,'guest.json'));
  guestPlan(spec,'/run/harniqo-guest/references');
  const { resourceId,network }=spec;
  const inputs={'guest.json':Buffer.from(JSON.stringify(spec))};
  for (const file of ['controller.pem','controller-ca.pem','gateway-ca.pem','guest.pem','guest.key','model.key']) {
    inputs[file]=await readServiceFile(join(source,file),true);
  }
  const server=new X509Certificate(inputs['guest.pem']);
  const controller=new X509Certificate(inputs['controller.pem']);
  const ca=new X509Certificate(inputs['controller-ca.pem']);
  const gateway=new X509Certificate(inputs['gateway-ca.pem']);
  if (!gateway.ca || inputs['model.key'].length!==32 || !server.checkIP(network.guest_ip)
    || !server.checkPrivateKey(createPrivateKey(inputs['guest.key'])) || !ca.ca || !controller.verify(ca.publicKey)) {
    throw Error('invalid_seed_identity');
  }
  // Re-encode PEM inputs so appended unrelated key material cannot enter the guest.
  inputs['controller.pem']=Buffer.from(controller.toString());
  inputs['controller-ca.pem']=Buffer.from(ca.toString());
  inputs['gateway-ca.pem']=Buffer.from(gateway.toString());
  inputs['guest.pem']=Buffer.from(server.toString());
  inputs['guest.key']=createPrivateKey(inputs['guest.key']).export({type:'pkcs8',format:'pem'});
  const write_files=Object.entries(inputs).map(([name,bytes])=>({
    path:'/etc/harniqo-guest/'+name,owner:'harniqo-guest:harniqo-guest',permissions:'0600',
    encoding:'b64',content:Buffer.from(bytes).toString('base64')
  }));
  if (networkId!==undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(networkId)) throw Error('invalid_network_id');
  const suffix=sha(Buffer.from((networkId??resourceId).replaceAll('-',''),'hex')).slice(0,10).match(/../gu);
  return {
    'user-data':'#cloud-config\n'+JSON.stringify({write_files,ssh_pwauth:false,disable_root:true})+'\n',
    'meta-data':JSON.stringify({'instance-id':resourceId,'local-hostname':'hqo-'+resourceId}),
    'network-config':JSON.stringify({version:2,ethernets:{workspace:{
      match:{macaddress:['52',...suffix].join(':')},dhcp4:false,dhcp6:false,'accept-ra':false,
      'link-local':[],addresses:[network.guest_ip+'/30']
    }}})
  };
}

async function createSeed(source,networkId) {
  const inputs=await seedInputs(source,networkId);
  const tmp=await mkdtemp(join(source,'.seed-'));
  try {
    for (const [name,content] of Object.entries(inputs)) {
      await writeFile(join(tmp,name),content,{mode:0o600,flag:'wx'});
    }
    await promisify(execFile)('/usr/bin/cloud-localds',
      ['--network-config=network-config','seed.iso','user-data','meta-data'],
      {cwd:tmp,env:{PATH:'/usr/bin:/bin',TMPDIR:tmp},timeout:30000});
    const iso=join(tmp,'seed.iso');
    await chmod(iso,0o600);
    const bytes=await readFile(iso);
    if (bytes.length<512 || bytes.length>16*1024**2) throw Error('invalid_seed_size');
    await link(iso,join(source,'seed.iso'));
    return sha(bytes);
  } finally { await rm(tmp,{recursive:true,force:true}); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    process.umask(0o077);
    console.log(await createSeed(process.argv[2],process.argv[3]));
  } catch {
    console.error('Workspace seed creation failed. Check private inputs and cloud-localds. Existing seeds are never overwritten.');
    process.exitCode=1;
  }
}

// First-install preflight, running as the owner of this profile. No network or ticket consumption.
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { checkInstallation, checkUpgrade } from '../../apps/runner/supervisor/service.mjs';
import { dirname, join } from 'node:path';
import { loadProfile } from '../workbench/managed-host.mjs';
import { readServiceFile } from '../../apps/control-plane/runner-registration/authority.ts';
import { databaseConnectionString } from '../../apps/control-plane/workbench-runtime.ts';

const [role,root,count,org,project,runner,mode]=process.argv.slice(2);
const read=file=>readServiceFile(file,true);
const json=async file=>JSON.parse((await read(file)).toString('utf8'));
const hash=value=>createHash('sha256').update(value).digest('hex');
function requireValid(valid) { if (!valid) throw Error('invalid_execution_profile'); }
function certificate(bytes) {
  const x=new X509Certificate(bytes);
  requireValid(x.validFromDate.getTime()<=Date.now() && Date.now()<x.validToDate.getTime());
  return x;
}
async function pair(certFile,keyFile) {
  const x=certificate(await read(certFile));
  requireValid(!x.ca && x.checkPrivateKey(createPrivateKey(await read(keyFile))));
  return x;
}
async function binding(route) {
  const file=route.providerGrantFile;
  const b=await json(file);
  const folder=dirname(file);
  const cert=await pair(join(folder,'gateway.pem'),join(folder,'gateway.key'));
  const scope=[org,project,route.endpointRef,route.secretRef].join('/');
  requireValid(b.kind==='harniqo.openbao.gateway.v1' && b.token===undefined && b.organizationId===org
    && b.projectId===project && b.endpointRef===route.endpointRef && b.secretRef===route.secretRef
    && b.providerBase===route.providerBase && /^https:\/\/localhost:(?:100[0-9]{2}|10100)$/u.test(b.origin)
    && new URL(b.origin).port!=='10023' && b.fingerprint===hash(cert.raw)
    && b.binding===hash('secret/data/harniqo/models/'+scope+'/'+b.fingerprint));
  certificate(b.ca);
}

async function check() {
  const files=JSON.parse(readFileSync(0,'utf8'));
  requireValid(files && Object.keys(files).length>0);
  for (const [name,expected] of Object.entries(files))
    requireValid(hash(await read(join(root,name)))===expected);
  if (role==='runner') {
    const config=await json(join(root,'config.json'));
    requireValid(config.managedWorkspaces.runnerId===runner && config.organizationId===org && config.projectId===project);
    if (mode==='upgrade') await checkUpgrade(config);
    else await checkInstallation(config,'execution');
    return;
  }
  const url=new URL(await databaseConnectionString(join(root,'database-url')));
  requireValid(url.username===(role==='preparer'?'harniqo_provisioner':'harniqo_model_gateway'));
  if (role==='preparer') {
    const p=await loadProfile(join(root,'config.json'));
    const x=certificate(await read(p.controllerCertFile));
    const ca=certificate(await read(p.controllerCaFile));
    requireValid(p.runnerId===runner && p.organizationId===org && p.projectId===project
      && p.slots.length===Number(count) && !x.ca && ca.ca && x.verify(ca.publicKey)
      && (await read(p.issuerKeyFile)).length===32);
    for (const slot of p.slots)
      requireValid(certificate(await read(slot.gatewayCaFile)).ca && (await read(slot.modelKeyFile)).length===32);
    return;
  }
  requireValid(role==='gateway' && Number.isInteger(Number(count)) && Number(count)>0 && Number(count)<=50);
  const masters=new Set();
  for(let i=1;i<=Number(count);i++) {
    const p=await json(join(root,'slot-'+i+'.json'));
    const x=await pair(p.certFile,p.keyFile);
    const ca=certificate(await read(p.caFile));
    const master=await read(p.modelKeyFile);
    requireValid(p.kind==='workspace-vm' && p.runnerId===runner && p.databaseFile===join(root,'database-url')
      && x.checkIP(p.host) && ca.ca && x.verify(ca.publicKey) && master.length===32 && !masters.has(hash(master))
      && p.routes.length>0);
    masters.add(hash(master));
    for(const route of p.routes) await binding(route);
  }
}
try { await check(); }
catch { console.error('Execution profile check failed. Check scope, credentials and certificate bindings.'); process.exitCode=1; }

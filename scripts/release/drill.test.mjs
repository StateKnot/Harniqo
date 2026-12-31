import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import format from '../../apps/desktop/src/main/update-format.js';
import { checkDesktop } from './drill.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
const source='a'.repeat(40);
const version='1.0.0';
const approval={source,version,channel:'preview'};
const common={appId:'org.harniqo.desktop',appName:'Harniqo',version,sourceCommit:source,sourceDirty:false,
  sha256:hash('package'),sourceInputHash:hash('inputs'),noticeSha256:hash('notice')};

async function materials(dir,target) {
  const sbom=JSON.stringify({components:[{name:'electron',properties:[
    {name:'harniqo:target',value:target},
    {name:'harniqo:license-sha256',value:hash('license')},
    {name:'harniqo:chromium-notice-sha256',value:hash('chromium')}
  ]}]});
  for (const [name,text] of Object.entries({'sbom.cdx.json':sbom,'NOTICE.txt':'notice',LICENSE:'license','LICENSES.chromium.html':'chromium'}))
    await writeFile(join(dir,name),text);
  return hash(sbom);
}

async function folder(t) {
  const dir=await mkdtemp(join(tmpdir(),'harniqo-release-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

test('a read-back feed must match the approved receipt, channel, sequence, installer and notices',async t=>{
  const dir=await folder(t);
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const updatePolicy={origin:'https://example.invalid',channel:'preview',
    publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')};
  const payload=join(dir,common.sha256);
  await mkdir(payload);
  const receipt={...common,sbomSha256:await materials(payload,'darwin-arm64'),platform:'darwin',arch:'arm64',packageFormat:'pkg',updatePolicy,
    appSubmission:randomUUID(),installerSubmission:randomUUID(),asarHash:hash('archive'),
    file:format.installerName('darwin','arm64',version)};
  const text=JSON.stringify(receipt);
  await writeFile(join(dir,'receipt.json'),text);
  const installer=join(dir,receipt.sha256,receipt.file);
  await writeFile(installer,'package');
  const manifest=async (sequence,key=privateKey)=>{
    const issued=Date.now();
    const bytes=Buffer.from(JSON.stringify({schema:1,appId:receipt.appId,version,sourceCommit:source,sequence,
      issued,expires:issued+format.lifetime,feed:format.feed(updatePolicy,'darwin','arm64'),sha256:receipt.sha256,size:7}));
    await writeFile(join(dir,'manifest.json'),JSON.stringify({
      payload:bytes.toString('base64'),signature:sign(null,bytes,key).toString('base64')}));
  };
  const run=(overrides={})=>checkDesktop(dir,'darwin-arm64',approval,{receipt_sha256:hash(text),previous_sequence:8,...overrides});
  await manifest(9);
  assert.equal((await run()).sequence,9);
  await assert.rejects(run({receipt_sha256:'0'.repeat(64)}));
  await assert.rejects(run({previous_sequence:9}));
  await assert.rejects(checkDesktop(dir,'darwin-arm64',{...approval,channel:'stable'},{receipt_sha256:hash(text),previous_sequence:8}));
  await manifest(10,generateKeyPairSync('ed25519').privateKey);
  await assert.rejects(run());
  await manifest(11);
  await writeFile(installer,'changed');
  await assert.rejects(run());
  await writeFile(installer,'package');
  await writeFile(join(payload,'LICENSES.chromium.html'),'substitute');
  await assert.rejects(run(),/Distribution material changed/);
  await writeFile(join(payload,'LICENSES.chromium.html'),'chromium');
  await writeFile(join(payload,'NOTICE.txt'),'changed');
  await assert.rejects(run());
});

test('Ubuntu requires an exact signed snapshot receipt and a newer packaging revision',async t=>{
  const dir=await folder(t);
  const receipt={...common,sbomSha256:await materials(dir,'linux-x64'),platform:'linux',arch:'x64',commit:source,packageFormat:'deb',asarSha256:hash('asar'),
    package:'harniqo-desktop_1.0.0-4_amd64.deb',inReleaseSha256:hash('signed snapshot'),fingerprint:'A'.repeat(40)};
  const text=JSON.stringify(receipt);
  await writeFile(join(dir,'receipt.json'),text);
  await writeFile(join(dir,receipt.package),'package');
  await writeFile(join(dir,'InRelease'),'signed snapshot');
  const run=(previous_sequence=3)=>checkDesktop(dir,'linux-x64',approval,{receipt_sha256:hash(text),previous_sequence});
  assert.equal((await run()).sequence,4);
  await assert.rejects(run(4));
  await writeFile(join(dir,'InRelease'),'other snapshot');
  await assert.rejects(run());
});

test('the trusted bundle verifier checks file bytes and cannot substitute a different commit or identity',async t=>{
  const {checkBundle}=await import('./drill.mjs');
  const dir=await mkdtemp(join(tmpdir(),'harniqo-runner-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const files={};
  for (const name of ['bundle.py','runtime.tar.gz']) {
    await writeFile(join(dir,name),'fixture');
    files[name]=hash('fixture');
  }
  const manifest={format:'harniqo.linux-amd64.v1',revision:source,identity:'runner',images:{},files,
    node:'6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6'};
  const text=JSON.stringify(manifest);
  await writeFile(join(dir,'release.json'),text);
  const run=(identity='runner',commit=source)=>checkBundle(dir,identity,commit,hash(text));
  assert.equal((await run()).release_sha256,hash(text));
  await assert.rejects(run('standalone'));
  await assert.rejects(run('runner','0'.repeat(40)));
  await writeFile(join(dir,'runtime.tar.gz'),'broken');
  await assert.rejects(run());
});

test('a release drill does not accept a substituted plan, an incomplete set of targets or a different source archive',async t=>{
  const {readBack}=await import('./drill.mjs');
  const dir=await folder(t);
  const plan={...approval,source_sha256:hash('source'),desktop:{},
    bundles:{standalone:hash('a'),external:hash('b'),runner:hash('r')}};
  const run=async()=>{
    const data=JSON.stringify(plan);
    await writeFile(join(dir,'plan.json'),data);
    return readBack(dir,hash(data));
  };
  await assert.rejects(run(),/DESKTOP_TARGETS/);
  await assert.rejects(readBack(dir,'a'.repeat(64)),/PLAN_DIGEST/);
  for (const key of ['darwin-arm64','darwin-x64','win32-x64','linux-x64'])
    plan.desktop[key]={receipt_sha256:hash(key),previous_sequence:0};
  delete plan.bundles.external;
  await assert.rejects(run(),/BUNDLE_TARGETS/);
  plan.bundles.external=hash('b');
  await writeFile(join(dir,'Harniqo-'+source+'.tar.gz'),'substitute');
  await assert.rejects(run(),/FILE_DIGEST/);
});

test('the CLI binds four desktop targets and three bundle kinds, without granting publication',async t=>{
  const dir=await folder(t);
  const root=fileURLToPath(new URL('../../',import.meta.url));
  const plan={...approval,source_sha256:hash('archive'),desktop:{},bundles:{}};
  await writeFile(join(dir,'Harniqo-'+source+'.tar.gz'),'archive');
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const updatePolicy={origin:'https://example.invalid',channel:plan.channel,
    publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')};
  for (const target of ['darwin-arm64','darwin-x64','win32-x64','linux-x64']) {
    const [platform,arch]=target.split('-');
    const path=join(dir,target);
    await mkdir(path);
    const receipt={...common,platform,arch,sha256:hash(target),asarSha256:hash('asar')};
    if (platform==='linux') {
      Object.assign(receipt,{commit:source,packageFormat:'deb',package:'harniqo-desktop_1.0.0-1_amd64.deb',
        inReleaseSha256:hash('snapshot'),fingerprint:'A'.repeat(40)});
      await writeFile(join(path,'InRelease'),'snapshot');
      await writeFile(join(path,receipt.package),target);
    } else {
      Object.assign(receipt,{updatePolicy,file:format.installerName(platform,arch,version)},platform==='darwin'
        ?{packageFormat:'pkg',appSubmission:randomUUID(),installerSubmission:randomUUID(),asarHash:hash('asar')}
        :{packageFormat:'msix',packageName:'StateKnot.Harniqo',packageVersion:'1.0.0.0',timestampVerified:true,checkOnly:false});
      await mkdir(join(path,receipt.sha256));
      await writeFile(join(path,receipt.sha256,receipt.file),target);
      const issued=Date.now();
      const bytes=Buffer.from(JSON.stringify({schema:1,appId:receipt.appId,version,sourceCommit:source,sequence:1,
        issued,expires:issued+format.lifetime,feed:format.feed(updatePolicy,platform,arch),sha256:receipt.sha256,size:target.length}));
      await writeFile(join(path,'manifest.json'),JSON.stringify({
        payload:bytes.toString('base64'),signature:sign(null,bytes,privateKey).toString('base64')}));
    }
    receipt.sbomSha256=await materials(platform==='linux'?path:join(path,receipt.sha256),target);
    const text=JSON.stringify(receipt);
    await writeFile(join(path,'receipt.json'),text);
    plan.desktop[target]={receipt_sha256:hash(text),previous_sequence:0};
  }
  const setup=spawnSync('python3',['-B','-c',
    'import bundle,json; print(json.dumps([bundle.NODE_SHA,bundle.IMAGES,bundle.CONFIGS]))'],
    {cwd:join(root,'deploy/private'),encoding:'utf8'});
  assert.equal(setup.status,0);
  const [node,images,configs]=JSON.parse(setup.stdout);
  for (const identity of ['runner','standalone','external']) {
    const path=join(dir,identity);
    await mkdir(path);
    const manifest={format:'harniqo.linux-amd64.v1',identity,revision:source,node,files:{},images:{}};
    const files=['bundle.py','runtime.tar.gz'];
    if (identity!=='runner') {
      await mkdir(join(path,'wheels'));
      files.push('wheels/test.whl');
      for (const name of identity==='standalone'?Object.keys(images):['postgres','seaweed','bao']) {
        manifest.images[name]={source:images[name],config:configs[name],id:configs[name]};
        files.push(name+'.tar');
      }
    }
    for (const file of files) {
      await writeFile(join(path,file),file);
      manifest.files[file]=hash(file);
    }
    const text=JSON.stringify(manifest);
    await writeFile(join(path,'release.json'),text);
    plan.bundles[identity]=hash(text);
  }
  const text=JSON.stringify(plan);
  await writeFile(join(dir,'plan.json'),text);
  const run=()=>spawnSync(process.execPath,['scripts/release/drill.mjs',dir,hash(text)],{cwd:root,encoding:'utf8'});
  const result=run();
  assert.equal(result.status,0,result.stderr);
  const record=JSON.parse(result.stdout);
  assert.equal(record.approved_for_distribution,false);
  assert.equal(record.bundles.standalone.images.identity,hash('identity.tar'));
  assert.equal(record.desktop['win32-x64'].installer_sha256,hash('win32-x64'));
  await writeFile(join(dir,'standalone/identity.tar'),'substituted');
  const failed=run();
  assert.equal(failed.status,1);
  assert.equal(failed.stdout,'');
  assert.match(failed.stderr,/BUNDLE_STANDALONE/);
  assert.ok(!failed.stderr.includes(dir));
});

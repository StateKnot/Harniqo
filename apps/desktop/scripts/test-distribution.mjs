import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { desktopInventory, includedPackages, notices, registryHashes, stageInventory, verifyInventory, writeInventory } from './distribution.mjs';

const directory = path.resolve(import.meta.dirname,'..');
const info = {appId:'org.harniqo.desktop',appName:'Harniqo',version:'0.1.0',sourceCommit:'a'.repeat(40),
  sourceInputHash:'b'.repeat(64),sourceDirty:false};
const module = name=>path.join(directory,'node_modules',name,'index.js');
const chunk = (...moduleIds)=>({output:[{type:'chunk',moduleIds},{type:'asset'}]});
const builds = {main:chunk(module('oauth4webapi')),renderer:chunk(module('react'),'\0vite/modulepreload-polyfill.js'),
  preview:[chunk(module('fflate'),module('pdfjs-dist'),module('react'))]};
const version = JSON.parse(await readFile(path.join(directory,'package.json'))).devDependencies.electron;

async function temp(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(),'harniqo-dist-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  return folder;
}

test('read only pinned registry tarball checksums from the packages section',()=>{
  const integrity=Buffer.alloc(64,5).toString('base64');
  const lock="lockfileVersion: '9.0'\npackages:\n  '@acme/name@1.2.3':\n    resolution: {integrity: sha512-"+integrity+
    '}\n  other@1.0.0:\n    resolution: {tarball: file:private}\nsnapshots:\n  ignore@1:\n    resolution: {integrity: sha512-'+integrity+'}\n';
  assert.deepEqual([...registryHashes(lock)],[['@acme/name@1.2.3','05'.repeat(64)]]);
  assert.equal(registryHashes(lock.replace(integrity,'bad')).size,0);
  assert.throws(()=>registryHashes('unknown'));
});

test('use actual scoped package owners across pnpm virtual and Windows paths',()=>{
  const id='C:\\repo\\node_modules\\.pnpm\\@scope+app@1\\node_modules\\@scope\\app\\dist\\worker.js?direct';
  const found=includedPackages({main:chunk(id,'\0'+id)});
  assert.deepEqual([...found.keys()],[path.normalize('C:/repo/node_modules/.pnpm/@scope+app@1/node_modules/@scope/app')]);
  assert.throws(()=>includedPackages({main:chunk('src/own.js')}));
});

test('retain separate copyright and notice files, refuse missing or empty license text',async t=>{
  const folder=await temp(t);
  await writeFile(path.join(folder,'NOTICE.md'),'copyright');
  await assert.rejects(notices(folder));
  await writeFile(path.join(folder,'LICENSE.txt'),' ');
  await assert.rejects(notices(folder));
  await writeFile(path.join(folder,'LICENSE.txt'),'license');
  assert.equal(await notices(folder),'LICENSE.txt\nlicense\nNOTICE.md\ncopyright');
});

test('inventory deduplicates across outputs, binds platform and refuses stale installed files',async t=>{
  const root=await temp(t);
  const folder=path.join(root,'resources');
  await mkdir(folder);
  const hashes=await writeInventory(folder,builds,info,version);
  const native = name => process.platform==='darwin' ? path.join(folder,'Electron-'+name) : path.join(root,name);
  for (const name of ['LICENSE','LICENSES.chromium.html']) {
    const bytes=await readFile(path.join(directory,'node_modules/electron/dist',name));
    await writeFile(native(name),bytes);
  }
  const material=await verifyInventory(folder,hashes);
  const flat=await temp(t);
  await stageInventory(flat,material);
  const receipt={...hashes,platform:process.platform,arch:process.arch};
  await verifyInventory(flat,receipt,'flat');
  await assert.rejects(verifyInventory(flat,{...receipt,arch:'other'},'flat'),/Wrong native distribution target/);
  await assert.rejects(stageInventory(flat,material),{code:'EEXIST'});
  for (const name of ['LICENSE','LICENSES.chromium.html']) {
    const file=native(name);
    const bytes=await readFile(file);
    await writeFile(file,Buffer.alloc(bytes.length,65));
    await assert.rejects(verifyInventory(folder,hashes),/Distribution material changed/);
    await rm(file);
    await assert.rejects(verifyInventory(folder,hashes),{code:'ENOENT'});
    await writeFile(file,bytes);
  }
  const {sbom,notice}=await desktopInventory(builds,info,version);
  assert.equal(await readFile(path.join(folder,'sbom.cdx.json'),'utf8'),sbom);
  assert.ok(!sbom.includes(directory) && !notice.includes(directory));
  assert.match(notice,/PDF\.js, Copyright/);
  const {components,dependencies}=JSON.parse(sbom);
  assert.deepEqual(components.map(c=>c.name),['fflate','oauth4webapi','pdfjs-dist','react','vite','electron']);
  assert.deepEqual(components.map(c=>c['bom-ref']),dependencies[0].dependsOn);
  assert.equal(components[3].properties[0].value,'preview,renderer');
  assert.equal(components[5].properties[0].value,process.platform+'-'+process.arch);
  assert.match(components[5].externalReferences[0].hashes[0].content,/^[a-f0-9]{64}$/);
  for(const name of ['NOTICE.txt','sbom.cdx.json']) {
    const file=path.join(folder,name);
    const original=await readFile(file);
    await writeFile(file,'changed');
    await assert.rejects(verifyInventory(folder,hashes),/Distribution material changed/);
    await writeFile(file,original);
  }
});

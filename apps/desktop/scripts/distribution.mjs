import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile, lstat } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const desktop = path.resolve(import.meta.dirname,'..');
const repository = path.resolve(desktop,'../..');
const sha256 = data => createHash('sha256').update(data).digest('hex');
const properties = values => Object.entries(values).map(([key,value])=>({name:'harniqo:'+key,value}));
const distribution = (url,alg,content) => ({type:'distribution',url,hashes:[{alg,content}]});

// Only accept the exact pnpm v9 registry resolution form used in this repository.
// A missing/unrecognised source must be reviewed before it can be shipped.
export function registryHashes(lock) {
  const section = lock.replaceAll('\r\n','\n').split('\npackages:\n')[1]?.split('\nsnapshots:\n')[0];
  assert.ok(section && lock.startsWith("lockfileVersion: '9.0'"));
  const hashes = new Map();
  for (const match of section.matchAll(/^  '?([^'\s]+)'?:\n    resolution: \{integrity: sha512-([a-zA-Z0-9+/]{86}==)\}$/gm)) {
    const bytes = Buffer.from(match[2], 'base64');
    assert.ok(bytes.length===64 && bytes.toString('base64')===match[2] && !hashes.has(match[1]));
    hashes.set(match[1],bytes.toString('hex'));
  }
  return hashes;
}

export async function notices(folder) {
  const files = (await readdir(folder)).filter(name=>/^(?:licen[cs]e|notice|copying|copyright)(?:[.-].*)?$/i.test(name)).sort();
  assert.ok(files.some(name=>/^(?:licen[cs]e|copying)\b/i.test(name)), 'Missing license text in '+path.basename(folder));
  const parts = [];
  for (const name of files) {
    const filename = path.join(folder,name);
    assert.ok((await lstat(filename)).isFile(),'Expected a regular license or notice file');
    const text = new TextDecoder('utf-8',{fatal:true}).decode(await readFile(filename));
    assert.ok(text.trim() && !text.includes('\0'),'Empty or binary distribution notice');
    parts.push(name+'\n'+text);
  }
  return parts.join('\n');
}

function packageDirectory(id) {
  // Vite's module-preload shim is generated from the installed Vite package.
  if (id.includes('vite/modulepreload-polyfill') || id.includes('vite/preload-helper')) {
    return path.dirname(require.resolve('vite/package.json'));
  }
  const file = id.replace(/^\0/,'').split('?')[0].replaceAll('\\','/');
  const marker = '/node_modules/';
  const start = file.lastIndexOf(marker);
  if (start<0) return;
  const prefix = file.slice(0,start+marker.length);
  const parts = file.slice(start+marker.length).split('/');
  const name = parts.slice(0,parts[0].startsWith('@') ? 2 : 1).join('/');
  return path.normalize(prefix+name);
}

export function includedPackages(outputs) {
  const packages = new Map();
  for (const [scope,result] of Object.entries(outputs)) {
    const chunks = [result].flat().flatMap(build=>build.output.filter(item=>item.type==='chunk'));
    assert.ok(chunks.length && chunks.some(chunk=>chunk.moduleIds.length),'Missing bundle metadata for '+scope);
    let external = false;
    for (const chunk of chunks) {
      for (const id of chunk.moduleIds) {
        const folder = packageDirectory(id);
        if (!folder) continue;
        external = true;
        if (!packages.has(folder)) packages.set(folder,new Set());
        packages.get(folder).add(scope);
      }
    }
    assert.ok(external,'No dependency metadata for '+scope);
  }
  return packages;
}

export async function desktopInventory(outputs,info,electronVersion) {
  const lock = await readFile(path.join(repository,'pnpm-lock.yaml'),'utf8');
  const hashes = registryHashes(lock);
  const components = new Map();
  for (const [folder,scopes] of includedPackages(outputs)) {
    const pkg = JSON.parse(await readFile(path.join(folder,'package.json'),'utf8'));
    const {name,version,license} = pkg;
    assert.match(name,/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/);
    assert.match(version,/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/);
    const key = name+'@'+version;
    const integrity = hashes.get(key);
    assert.ok(integrity,'Missing locked registry archive for '+key);
    assert.ok(['MIT','BSD-3-Clause','Apache-2.0'].includes(license),'Review distribution license for '+key);
    const text = await notices(folder);
    if (components.has(key)) {
      const previous = components.get(key);
      assert.ok(text===previous.text && license===previous.license,'Conflicting package metadata for '+key);
      for (const scope of scopes) previous.scopes.add(scope);
    } else {
      components.set(key,{name,version,license,integrity,text,scopes});
    }
  }
  const dependencies = [];
  let notice = 'Harniqo '+info.version+'\n'+await readFile(path.join(repository,'LICENSE'),'utf8');
  for (const key of [...components.keys()].sort()) {
    const {name,version,license,text,integrity,scopes} = components.get(key);
    const url = 'https://registry.npmjs.org/'+name+'/-/'+name.split('/').at(-1)+'-'+version+'.tgz';
    const purl = 'pkg:npm/'+key.replace(/^@/,'%40');
    dependencies.push({type:'library','bom-ref':purl,name,version,purl,licenses:[{license:{id:license}}],
      externalReferences:[distribution(url,'SHA-512',integrity)],
      properties:properties({'bundles':[...scopes].sort().join(','),'notice-sha256':sha256(text)})});
    notice += '\n===== '+key+' ('+license+') =====\n';
    if (name==='pdfjs-dist') notice += 'PDF.js, Copyright 2024 Mozilla Foundation. Bundled for offline preview.\n';
    notice += text+'\n';
  }

  const target = process.platform+'-'+process.arch;
  const zip = 'electron-v'+electronVersion+'-'+target+'.zip';
  assert.equal(require('electron/package.json').version,electronVersion);
  const checksum = require('electron/checksums.json')[zip];
  assert.match(checksum,/^[a-f0-9]{64}$/);
  // Reviewed against all four native archives in m804-native-archives-2026-12-26.
  // Windows ships additional Chromium notices. Keep exact bytes including line endings.
  assert.ok(electronVersion==='45.2.1' && ['darwin-arm64','darwin-x64','linux-x64','win32-x64'].includes(target),
    'Review native license files before changing Electron or adding a target');
  const nativeProperties = properties({
    target,
    'license-sha256':'5154e165bd6c2cc0cfbcd8916498c7abab0497923bafcd5cb07673fe8480087d',
    'chromium-notice-sha256':process.platform==='win32'
      ? '7dac8267ac6da8d959cfe88f5f055b18a397f10230380b5329125e167bf5639b'
      : '214152f78cc0b611f63ff8faefcc6670c4605ffbff05f092bb671e6df80ce741',
  });
  const ref = 'electron-'+target;
  const nativeNotices = process.platform==='darwin' ? 'Contents/Resources/Electron-' : '';
  notice += '\n===== Electron '+electronVersion+' and bundled Chromium components =====\n'
    +'See '+nativeNotices+'LICENSE and '+nativeNotices+'LICENSES.chromium.html in the installed distribution.\n';
  dependencies.push({type:'framework','bom-ref':ref,name:'electron',version:electronVersion,
    licenses:[{license:{id:'MIT'}}],properties:nativeProperties,
    externalReferences:[distribution('https://github.com/electron/electron/releases/download/v'+electronVersion+'/'+zip,'SHA-256',checksum)]});
  const app = {type:'application','bom-ref':info.appId,name:info.appName,version:info.version,licenses:[{license:{id:'MIT'}}],
    properties:properties({target,commit:info.sourceCommit,dirty:String(info.sourceDirty),'source-input-sha256':info.sourceInputHash,
      'pnpm-lock-sha256':sha256(lock),'notice-sha256':sha256(notice)})};
  const bom = {bomFormat:'CycloneDX',specVersion:'1.6',version:1,metadata:{component:app},
    components:dependencies,dependencies:[{ref:info.appId,dependsOn:dependencies.map(dep=>dep['bom-ref'])}]};
  return {notice,sbom:JSON.stringify(bom,null,2)+'\n'};
}

export const documents = {'NOTICE.txt':'noticeSha256','sbom.cdx.json':'sbomSha256'};

export async function writeInventory(output,outputs,info,electronVersion) {
  const {notice,sbom} = await desktopInventory(outputs,info,electronVersion);
  await writeFile(path.join(output,'NOTICE.txt'),notice,{flag:'wx'});
  await writeFile(path.join(output,'sbom.cdx.json'),sbom,{flag:'wx'});
  return {noticeSha256:sha256(notice),sbomSha256:sha256(sbom)};
}

async function checkedFile(file,expected) {
  assert.ok((await lstat(file)).isFile());
  const bytes = await readFile(file);
  assert.equal(sha256(bytes),expected,'Distribution material changed: '+path.basename(file));
  return bytes;
}

// Before packaging only the generated documents exist.
export async function verifyDocuments(directory,info) {
  const files = {};
  for (const [name,key] of Object.entries(documents)) {
    files[name] = await checkedFile(path.join(directory,name),info[key]);
  }
  return files;
}

export async function verifyInventory(directory,info,layout='native') {
  const files = await verifyDocuments(directory,info);
  const {components} = JSON.parse(files['sbom.cdx.json']);
  const matches = components.filter(c=>c.name==='electron');
  assert.equal(matches.length,1,'Expected one Electron component');
  const value = name => {
    const entries = matches[0].properties.filter(p=>p.name==='harniqo:'+name);
    assert.equal(entries.length,1,'Expected one Electron property: '+name);
    return entries[0].value;
  };
  const flat = layout==='flat';
  assert.ok(flat || layout==='native');
  const platform = flat ? info.platform : process.platform;
  const arch = flat ? info.arch : process.arch;
  assert.equal(value('target'),platform+'-'+arch,'Wrong native distribution target');
  const mac = !flat && platform==='darwin';
  const file = name => mac ? path.join(directory,'Electron-'+name)
    : path.join(directory,flat ? '.' : '..',name);
  files.LICENSE = await checkedFile(file('LICENSE'),value('license-sha256'));
  files['LICENSES.chromium.html'] = await checkedFile(file('LICENSES.chromium.html'),value('chromium-notice-sha256'));
  return files;
}

// Write only the bytes verified above, without re-opening the inputs.
export async function stageInventory(directory,files) {
  for (const name of [...Object.keys(documents),'LICENSE','LICENSES.chromium.html']) {
    await writeFile(path.join(directory,name),files[name],{flag:'wx'});
  }
}

// Called by the Ubuntu release job on the expanded deb before signing.
if (import.meta.main) {
  assert.equal(process.platform,'linux');
  assert.equal(process.argv.length,5);
  const [resources,manifest,repository] = process.argv.slice(2);
  const info = JSON.parse(await readFile(manifest,'utf8'));
  await stageInventory(repository,await verifyInventory(resources,info));
}

import {readFile,readdir,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {parseManifest} from '../../packages/adapters/plugin/protocol.ts';

const [action,root,directory,...rest]=process.argv.slice(2);
async function summary(path) {
  const file=await stat(path);
  if (!file.isFile() || file.size>8192) throw Error('INVALID_PLUGIN_FILE');
  const raw=await readFile(path);
  const {id,version,protocol}=parseManifest(JSON.parse(raw.toString('utf8')));
  return {id,version,protocol,manifestSha256:createHash('sha256').update(raw).digest('hex')};
}
async function run() {
  if (!rest.length && !directory && !root && action==='list') {
    const folder=new URL('./plugins/',import.meta.url);
    return Promise.all((await readdir(folder)).filter(f=>f.endsWith('.json')).sort().map(f=>summary(new URL(f,folder))));
  }
  if (root && !rest.length) {
    if (!directory && action==='check') return summary(root);
    if (!directory && action==='connect') return (await import('./dedicated-provision.mjs')).connectPlugin(resolve(root));
    if (directory && action==='publish') {
      const {id}=await summary(resolve(root,'plugin.json'));
      return (await import('./dedicated-provision.mjs')).publish(id,resolve(root),resolve(directory));
    }
  }
  throw Error('usage');
}
try { console.log(JSON.stringify(await run(),null,2)); }
catch (e) {
  console.error(e.message==='usage'?'plugin.mjs list | check FILE | connect ROOT | publish ROOT TARGETS':
    /^[A-Z_]+$/u.test(e.message)?e.message:'PLUGIN_CONFIGURATION_OR_ENDPOINT_INVALID');
  process.exitCode=1;
}

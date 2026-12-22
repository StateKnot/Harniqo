import {createHash, randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {readServiceFile} from '../runner-registration/authority.ts';
import type {PlatformMetadata} from '../workbench-routes.ts';
import release from '../../../package.json' with {type:'json'};

export async function startReplica(pool:Pool, kind:'api'|'runner'|'dispatch', organization:string|undefined,
  platform:PlatformMetadata, env:NodeJS.ProcessEnv, instance:string=randomUUID()) {
  const {HARNIQO_FLEET_NODE:host,HARNIQO_FLEET_RELEASE_FILE:path}=env;
  if(host===undefined && path===undefined) return;
  if(!organization || !host || !path || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(host)) throw Error('invalid_fleet_node');
  const raw=await readServiceFile(path,false);
  const installed=JSON.parse(raw.toString('utf8'));
  if(installed.format!=='harniqo.linux-amd64.v1' || !['external','standalone'].includes(installed.identity)
      || installed.revision!==platform.build_id || release.version!==platform.software_version)
    throw Error('wrong_fleet_release');
  const manifest=createHash('sha256').update(raw).digest('hex');
  async function beat(running:boolean) {
    await pool.query('SELECT harniqo_deploy.report_replica($1,$2,$3,$4,$5,$6,$7,$8)',
      [organization,platform.platform_id,platform.platform_epoch,instance,kind,host,manifest,running]);
  }
  await beat(true);
  let active:Promise<void>|undefined;
  const timer=setInterval(()=>{
    active??=beat(true).catch(()=>console.error('Replica heartbeat unavailable.')).finally(()=>{active=undefined;});
  },4000);
  timer.unref();
  return async()=>{
    clearInterval(timer);
    await active;
    await beat(false).catch(()=>console.error('Replica lease will expire.'));
  };
}

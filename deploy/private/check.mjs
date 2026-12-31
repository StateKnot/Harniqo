// Run from the release tree. Report a bounded phase only, never an SDK error.
import {isDeepStrictEqual} from 'node:util';
import {createHash,randomBytes,randomUUID,X509Certificate} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {setTimeout as wait} from 'node:timers/promises';
import {join} from 'node:path';
import {createSecureContext} from 'node:tls';
import {isIP} from 'node:net';
import {parseAuthenticationDiscovery} from '../../packages/contracts/discovery.ts';
import {createAccessTokenVerifier} from '../../apps/control-plane/workbench-access/index.ts';
import {loadS3ObjectStore} from '../../apps/control-plane/workbench-assets/object-store.ts';
import {loadRunnerAuthority} from '../../apps/control-plane/runner-registration/authority.ts';
import {contractValidator} from '../../packages/contracts/validation.ts';
import {validateSeed} from '../workbench/bootstrap.mjs';

const [dir,mode]=process.argv.slice(2);
const file=name=>readFile(join(dir,name));
const json=async name=>JSON.parse(await file(name));
const require=ok=>{if(!ok) throw Error();};

async function request(url, options={}, canary) {
  const result=await fetch(url,{...options,signal:AbortSignal.timeout(8000),redirect:'error'});
  if(canary!==undefined) require(result.headers.get('x-harniqo-canary')===canary);
  require(result.status===200);
  let data='';
  for await(const chunk of result.body) {
    data+=Buffer.from(chunk).toString('latin1');
    require(data.length<=256*1024);
  }
  return JSON.parse(Buffer.from(data,'latin1').toString('utf8'));
}

async function tls(prefix,host) {
  const cert=await file(prefix+'.pem'),key=await file(prefix+'.key');
  createSecureContext({cert,key});
  const x=new X509Certificate(cert);
  require(Date.parse(x.validFrom)<=Date.now()&&Date.now()<Date.parse(x.validTo));
  require(isIP(host)?x.checkIP(host):x.checkHost(host));
}

async function roundTrip(store,profile) {
  const key=['harniqo',profile.organizationId,profile.projectId,randomUUID(),randomUUID()].join('/');
  const data=randomBytes(32);
  await store.put(key,[data],data.length,createHash('sha256').update(data).digest('hex'),AbortSignal.timeout(15000));
  try {
    const chunks=[];
    let bytes=0;
    for await(const chunk of await store.get(key,AbortSignal.timeout(15000))) {
      bytes+=chunk.length;
      require(bytes<=data.length);
      chunks.push(chunk);
    }
    require(Buffer.concat(chunks).equals(data));
  } finally {
    await store.remove(key,AbortSignal.timeout(15000));
  }
}

async function ensureBucket(site,create) {
  const {S3Client,HeadBucketCommand,CreateBucketCommand}=createRequire(
    new URL('../../apps/control-plane/package.json',import.meta.url))('@aws-sdk/client-s3');
  const {region,endpoint,bucket}=await json('assets.json');
  require(endpoint==='http://127.0.0.1:'+site.objects.port&&bucket===site.objects.bucket);
  const {accessKey,secretKey}=(await json('s3.json')).identities[0].credentials[0];
  const client=new S3Client({region,endpoint,forcePathStyle:true,maxAttempts:1,
    credentials:{accessKeyId:accessKey,secretAccessKey:secretKey}});
  const signal=AbortSignal.timeout(60000);
  try {
    while(!signal.aborted) {
      try {
        await client.send(new HeadBucketCommand({Bucket:bucket}),{abortSignal:signal});
        return;
      } catch(error) {
        if(error.$metadata?.httpStatusCode===404&&create) {
          await client.send(new CreateBucketCommand({Bucket:bucket}),{abortSignal:signal});
          return;
        }
        if([403,404].includes(error.$metadata?.httpStatusCode)) throw error;
        await wait(1000);
      }
    }
    throw Error();
  } finally {client.destroy();}
}

async function checkControl(site) {
  const discovery=parseAuthenticationDiscovery(await json('discovery.json'));
  const {access,platform}=await json('workbench.json'),seed=await json('seed.json');
  validateSeed(seed);
  require(contractValidator('PlatformMetadata')(platform));
  createAccessTokenVerifier(access);
  require(access.issuer===discovery.issuer&&access.desktopClientId===discovery.client_id&&
    seed.profile.organizationId===access.organizationId&&seed.identities[0].issuer===access.issuer);
  phase='api_tls';
  await tls('api',site.host);
  phase='runner_tls';
  await tls('runner',site.host);
  const authority=await loadRunnerAuthority('/usr/bin/openssl',join(dir,'runner-issuer.pem'),join(dir,'runner-issuer.key'));
  const issuer=new X509Certificate(authority.ca);
  require(issuer.validFromDate<=new Date()&&issuer.validToDate.getTime()>Date.now()+86401000);
  require((await file('broker.key')).length===32);
  if(site.identity.mode==='standalone') {
    phase='identity_tls';
    await tls('identity',site.host);
  }
  if(site.openbao) {
    phase='openbao_tls';
    await tls('bao','localhost');
  }
  phase='object_store';
  const assets=await json('assets.json'),url=new URL(assets.endpoint);
  require(url.protocol==='https:'||['127.0.0.1','[::1]'].includes(url.hostname));
  const store=await loadS3ObjectStore(join(dir,'assets.json'));
  try {
    if(mode!=='local') {
      phase='oidc';
      const provider=await request(access.issuer.replace(/\/$/,'')+'/.well-known/openid-configuration');
      require(provider.issuer===access.issuer&&provider.jwks_uri===access.jwksUri);
      for(const field of ['token_endpoint','authorization_endpoint']) {
        const ep=new URL(provider[field]);
        require(ep.protocol==='https:'&&!ep.username&&!ep.password&&!ep.hash);
      }
      require(!provider.code_challenge_methods_supported||provider.code_challenge_methods_supported.includes('S256'));
      phase='jwks';
      const jwks=await request(access.jwksUri);
      require(jwks.keys.some(k=>(!k.use||k.use==='sig')&&(!k.alg||k.alg===access.algorithm)&&
        k.kty===(access.algorithm==='RS256'?'RSA':'EC')));
      if(mode==='dependencies'&&!site.objects) {
        phase='s3_round_trip';
        await roundTrip(store,seed.profile);
      } else if(mode==='live') {
        for(const origin of [`https://${site.host}:${site.httpsPort}`,
            ...(site.httpPort?[`http://${site.host}:${site.httpPort}`]:[])]) {
          phase=origin.startsWith('https:')?'api_discovery':'http_discovery';
          const doc=parseAuthenticationDiscovery(await request(origin+'/v1/auth/discovery'));
          require(doc.issuer===access.issuer&&doc.client_id===access.desktopClientId);
        }
      }
    }
  } finally {store.close();}
}

async function checkCutover(site) {
  const {platform,access}=await json('workbench.json');
  const origin='https://'+site.host+':'+site.httpsPort;
  if(mode==='fleet') {
    phase='fleet_discovery';
    for(const base of [origin,'http://'+site.host+':'+site.httpPort]) {
      const discovery=parseAuthenticationDiscovery(await request(base+'/v1/auth/discovery'));
      require(discovery.issuer===access.issuer&&discovery.client_id===access.desktopClientId);
    }
  }
  let token='';
  for await(const chunk of process.stdin) {
    token+=chunk.toString('utf8');
    require(token.length<=65536);
  }
  require(/^[\x21-\x7e]+$/u.test(token));
  const headers={authorization:'Bearer '+token};
  const marker=mode==='canary'?'restricted':null;
  phase='desktop_handshake';
  const body=JSON.stringify({component:'desktop',build_id:'upgrade-probe',
    software_version:platform.minimum_component_versions.desktop,supported_contract_versions:['0.1.0']});
  const actual=await request(origin+'/v1/handshakes',
    {method:'POST',headers:{...headers,'content-type':'application/json'},body},marker);
  require(isDeepStrictEqual(actual,platform));
  phase='workbench_deployments';
  const targets=await request(origin+'/v1/workbench/deployments',{headers},marker);
  require(contractValidator('WorkbenchDeploymentList')(targets));
  if(mode==='promote') {
    phase='runner_tls_boundary';
    const denied=await fetch('https://'+site.host+':'+site.runnerPort+'/runner/v1/handshakes',
      {method:'POST',signal:AbortSignal.timeout(8000),redirect:'error'});
    await denied.body?.cancel();
    require(denied.status===401);
  }
}

// On restore the cluster has already been migrated. Check the real logins and
// epoch before enabling any writer, without replaying initialization grants.
async function checkRecovered(site) {
  const {Client}=createRequire(new URL('../../apps/control-plane/package.json',import.meta.url))('pg');
  const {recovery}=await json('deployment.json');
  const {platform}=await json('workbench.json');
  require(recovery.epoch===platform.platform_epoch&&recovery.platform===platform.platform_id);
  let migrator;
  for(const role of ['admin','migrator','control','worker','runner_api','runner_operator','provisioner','model_gateway']) {
    const name='harniqo_'+role;
    const url=new URL((await file(role+'.database-url')).toString().trim());
    require(url.protocol==='postgresql:'&&url.username===name&&url.hostname==='127.0.0.1'&&
      Number(url.port)===site.databasePort&&url.pathname==='/harniqo'&&!url.search&&!url.hash);
    const client=new Client({connectionString:url.href,connectionTimeoutMillis:5000,query_timeout:5000});
    try {
      await client.connect();
      require((await client.query('SELECT current_user')).rows[0].current_user===name);
      if(role==='migrator') migrator=url.href;
      if(role==='admin') {
        const result=await client.query(
          'SELECT platform,epoch,generation,snapshot,activated_at FROM harniqo_recovery.sites ORDER BY generation DESC LIMIT 1');
        const row=result.rows[0];
        require(row.activated_at&&row.epoch===recovery.epoch&&row.platform===recovery.platform&&
          Number(row.generation)===recovery.generation&&row.snapshot===recovery.snapshot);
      }
    } finally {await client.end();}
  }
  return migrator;
}

let phase='configuration';
let verifiedFiles;
try {
  require(['local','objects','dependencies','live','recovered','restored-data','restored-objects','canary','promote','fleet'].includes(mode));
  const site=await json('site.json');
  if(mode==='canary'||mode==='promote'||mode==='fleet') {
    await checkCutover(site);
  } else if(mode==='recovered'||mode==='restored-data') {
    phase='restored_authority';
    const migrator=await checkRecovered(site);
    if(mode==='restored-data') {
      phase='restored_files';
      const {checkRestoredFiles}=await import('../../apps/control-plane/workbench-assets/recovery.ts');
      const store=await loadS3ObjectStore(join(dir,'assets.json'));
      try {verifiedFiles=await checkRestoredFiles(migrator,store);}
      catch(error) {
        if(['RESTORED_SITE_MISMATCH','restored_reference_mismatch','restored_object_unavailable','restored_object_missing',
            'restored_object_corrupt'].includes(error.message)) phase=error.message;
        throw error;
      } finally {store.close();}
    }
  } else if(mode==='objects'||mode==='restored-objects') {
    phase='s3_bucket';
    await ensureBucket(site,mode==='objects');
    phase='s3_round_trip';
    const store=await loadS3ObjectStore(join(dir,'assets.json'));
    try {await roundTrip(store,await json('profile.json'));} finally {store.close();}
  } else {
    await checkControl(site);
  }
  console.log(JSON.stringify({checked:mode,verifiedFiles}));
} catch {
  console.error(JSON.stringify({failed:phase}));
  process.exitCode=1;
}

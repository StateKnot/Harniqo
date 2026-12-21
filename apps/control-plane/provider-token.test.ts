import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { providerToken } from './provider-token.ts';
import { checkModel, gatewayProvider } from './workbench-worker/model-checks.ts';

test('host model check and gateway use explicit, non-interchangeable credentials', async t=>{
  const dir=await mkdtemp(join(await realpath(tmpdir()),'harniqo-grant-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const ref={endpointRef:randomUUID(),secretRef:randomUUID()};
  const route={...ref,providerBase:'https://model.example.invalid/v1'};
  const raw=join(dir,'token'), grant=join(dir,'grant');
  await writeFile(raw,'fixture-token\n',{mode:0o600});
  await writeFile(grant,JSON.stringify({kind:'harniqo.openbao.model.v1',token:'fixture-grant'}),{mode:0o600});
  assert.equal(await providerToken({...route,providerTokenFile:raw},ref),'fixture-token');
  await writeFile(raw,'new-token');
  assert.equal(await providerToken({...route,providerTokenFile:raw},ref),'new-token');
  for (const source of [{providerTokenFile:grant},{providerGrantFile:raw},
    {providerGrantFile:grant,providerTokenFile:raw},{providerGrantFile:grant},{}]) {
    const provider={...route,...source};
    await assert.rejects(providerToken(provider,ref),/invalid_provider_credential|provider_grant_unavailable/);
    const result=await checkModel({...ref,id:randomUUID(),lease:randomUUID(),model:'fixture'},
      gatewayProvider([provider]),async()=>assert.fail('misconfigured route used'),AbortSignal.timeout(1000),
      {resolve:async()=>assert.fail('contacted provider')});
    assert.equal(result,'route_unavailable');
  }
});

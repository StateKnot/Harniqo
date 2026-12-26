import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvironmentStore } from '../src/main/environments';

function setup(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'harniqo-env-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {dir,file:join(dir,'environments.json'),store:new EnvironmentStore(dir)};
}
const lab={origin:'http://lab.invalid:10050',apiOrigin:'https://api.invalid',
  metadata:{issuer:'https://issuer.invalid/tenant',client_id:'desktop',required_scopes:['openid','profile']}};
const cloud={...lab,origin:'https://api.invalid'};

test('only public environment fields are saved and names resolve to one exact login binding across restart',t=>{
  const {dir,store,file}=setup(t);
  const active={...lab,account:'PRIVATE',metadata:{...lab.metadata,secret:'PRIVATE'},accessToken:'PRIVATE'};
  store.save('开发',active);
  const labId=store.list()[0]!.id;
  store.save('云端',cloud);
  assert.throws(()=>store.save('开发',cloud),/environment_name_taken/);
  assert.ok(!readFileSync(file,'utf8').includes('PRIVATE'));
  if (process.platform!=='win32') assert.equal(statSync(file).mode & 0o777,0o600);
  const restored=new EnvironmentStore(dir);
  assert.deepEqual(restored.list().map(item=>item.name),['云端','开发']);
  assert.ok(restored.matches(labId,lab));
  for (const changed of [cloud,{...lab,apiOrigin:'https://other.invalid'}, {...lab,apiOrigin:undefined},
    ...[{issuer:'https://new.invalid'},{client_id:'changed'},{required_scopes:['openid']}]
      .map(delta=>({...lab,metadata:{...lab.metadata,...delta}}))]) assert.ok(!restored.matches(labId,changed));
  restored.save('新名称',lab);
  assert.deepEqual(restored.list().map(item=>item.name),['新名称','云端']);
});

test('completing an HTTP login creates a separate workbench binding without moving credentials',async t=>{
  const {dir,store}=setup(t);
  const login={...lab,apiOrigin:undefined};
  store.save('login',login);
  const prior=store.list()[0]!;
  assert.equal(store.matches(prior.id,lab),false);
  store.save('workbench',lab);
  const reopened=new EnvironmentStore(dir);
  const current=reopened.list()[0]!;
  assert.notEqual(current.id,prior.id);
  assert.equal(reopened.matches(current.id,lab),true);
  assert.equal(reopened.matches(current.id,login),false);
  await reopened.forget(current.id,async active=>{
    assert.equal(active.apiOrigin,lab.apiOrigin);
    return true;
  });
  assert.deepEqual(store.list(),[prior]);
  assert.equal(store.matches(prior.id,login),true);
});

test('forget clears only the named binding and keeps its settings on credential cleanup failure',async t=>{
  const {store}=setup(t);
  store.save('云端',cloud);
  store.save('开发',lab);
  const id=store.list()[0]!.id;
  await assert.rejects(store.forget(id,async()=>false),/environment_storage/);
  assert.equal(store.list().length,2);
  await store.forget(id,async active=>{assert.deepEqual(active,lab);return true;});
  assert.deepEqual(store.list().map(item=>item.name),['云端']);
  await assert.rejects(store.forget(id,async()=>assert.fail('unexpected deletion')),/invalid_environment/);
});

test('unsafe origins, misleading labels, damaged and rebound environment records fail closed',t=>{
  const {store,file}=setup(t);
  for(const origin of ['file:///tmp/local','http://user:secret@lab.invalid','http://lab.invalid/path','http://lab.invalid?a=b'])
    assert.throws(()=>store.save('bad',{...lab,origin}));
  assert.throws(()=>store.save('bad\u202e',lab));
  assert.throws(()=>store.save('bad',{...lab,apiOrigin:'http://lab.invalid'}));
  store.save('开发',lab);
  const data=JSON.parse(readFileSync(file,'utf8'));
  data[0].apiOrigin='https://other.invalid';
  writeFileSync(file,JSON.stringify(data));
  assert.throws(()=>store.list(),/environment_storage/);
  writeFileSync(file,'{');
  assert.throws(()=>store.save('云端',cloud),/environment_storage/);
  assert.equal(readFileSync(file,'utf8'),'{');
});

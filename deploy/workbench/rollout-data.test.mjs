import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyRolloutData } from './rollout-data.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
async function fixture(t) {
  const root=await mkdtemp(join(await realpath(tmpdir()),'harniqo-backup-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'source'),target=join(root,'backup'),stage=join(root,'stage');
  await mkdir(source,{mode:0o700});
  const ids=[randomUUID(),randomUUID()].sort();
  const plan={subject:{job_id:randomUUID()},sessions:[...ids,ids[0]].map(workspace_id=>({workspace_id,session_id:randomUUID()}))};
  const files=[];
  for (const workspace_id of ids) {
    const data=randomBytes(1048576+15);
    await writeFile(join(source,workspace_id+'.bin'),data,{mode:0o600});
    files.push({workspace_id,bytes:data.length,sha256:hash(data)});
  }
  const doc={schema:'harniqo.workspace-export.v1',consistency:'application',plan,format_sha256:hash('format'),files};
  const save=async value=>{
    const text=JSON.stringify(value);
    await writeFile(join(source,'export.json'),text,{mode:0o600});
    return hash(text);
  };
  const digest=await save(doc);
  const backup=(expected=digest,load=async()=>plan)=>copyRolloutData(['backup',source,target,expected],load);
  const restore=()=>copyRolloutData(['restore-copy',target,stage,digest],async()=>plan);
  return {plan,source,target,stage,digest,doc,save,backup,restore,name:ids[0]+'.bin'};
}

test('offline VM backup records filesystem consistency, never application quiescence',async t=>{
  const {plan,doc,save,backup}=await fixture(t);
  plan.subject.releases={source:{profile:'workspace_vm'}};
  await assert.rejects(backup(await save(doc)),/EXPORT_PLAN_MISMATCH/);
  doc.consistency='filesystem';
  assert.equal((await backup(await save(doc))).workspaces,2);
});

test('one private copy per workspace, read back before commit, restore into a new directory',async t=>{
  const {plan,source,target,stage,digest,backup,restore,name}=await fixture(t);
  assert.deepEqual(await backup(),{job_id:plan.subject.job_id,backup_sha256:digest,workspaces:2,action:'backup'});
  await assert.rejects(backup(),{code:'EEXIST'});
  assert.equal((await restore()).backup_sha256,digest);
  assert.deepEqual(await readFile(join(stage,name)),await readFile(join(source,name)));
  assert.equal((await stat(join(stage,name))).mode&0o777,0o600);
  assert.equal(hash(await readFile(join(stage,'restored.json'))),digest);
  assert.equal(hash(await readFile(join(target,'backup.json'))),digest);
});
test('wrong scope, missing workspace, changed plan and invalid digest cannot finish',async t=>{
  const {plan,target,doc,save,backup}=await fixture(t);
  await assert.rejects(backup(hash('wrong')),/DIGEST_MISMATCH/);
  await assert.rejects(backup(undefined,async()=>({...plan,sessions:[]})),/PLAN_MISMATCH/);
  await assert.rejects(backup(await save({...doc,files:doc.files.slice(1)})),/INVALID_WORKSPACE_EXPORT/);
  let calls=0;
  await assert.rejects(backup(await save(doc),async()=>++calls===1?plan:null),/PLAN_CHANGED/);
  await assert.rejects(stat(join(target,'backup.json')),{code:'ENOENT'});
});
test('reject unsafe files, swapped links and damaged backups',async t=>{
  const f=await fixture(t);
  const file=join(f.source,f.name);
  await chmod(file,0o644);
  await assert.rejects(f.backup(),/UNSAFE_EXPORT_FILE/);
  const g=await fixture(t);
  await rm(join(g.source,g.name));
  await symlink(file,join(g.source,g.name));
  await assert.rejects(g.backup(),{code:'ELOOP'});
  const h=await fixture(t);
  await h.backup();
  await writeFile(join(h.target,h.name),randomBytes(h.doc.files[0].bytes));
  await assert.rejects(h.restore(),/WORKSPACE_DIGEST_MISMATCH/);
  await assert.rejects(stat(join(h.stage,'restored.json')),{code:'ENOENT'});
});

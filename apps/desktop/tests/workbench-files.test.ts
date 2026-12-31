import { platformBuild } from './platform-fixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { once } from 'node:events';
import { test } from 'node:test';
import { electronUploadInit, suggestedDownload } from '../src/main/files';
import { DesktopWorkbench } from '../src/main/workbench';
const org = '00000000-0000-4000-8000-000000000001';
const project = '00000000-0000-4000-8000-000000000002';
const deployment = '00000000-0000-4000-8000-000000000003';
const revision = '00000000-0000-4000-8000-000000000004';
const session = '00000000-0000-4000-8000-000000000005';
const uploadId = '00000000-0000-4000-8000-000000000006';
const fileId = '00000000-0000-4000-8000-000000000007';
const snapshotId = '00000000-0000-4000-8000-000000000008';
const runId = '00000000-0000-4000-8000-000000000009';
const artifactId = '00000000-0000-4000-8000-000000000010';
const origin = 'https://platform.example.invalid';
const base = `/v1/organizations/${org}/projects/${project}`;
const key = 'test-command-key-0001';

test('Electron owns upload framing and preserves the frozen stream, authorization and cancellation', async () => {
  for (const size of [0, 12]) {
    const init = { method: 'PUT', signal: new AbortController().signal, duplex: 'half',
      headers: { 'Content-Length': String(size), 'content-type': 'application/octet-stream', authorization: 'Bearer fixture' },
      body: new Blob([new Uint8Array(size)]).stream() };
    const upload = electronUploadInit(init)!;
    const headers = new Headers(upload.headers);
    assert.equal(headers.has('content-length'), false);
    assert.equal(init.headers['Content-Length'], String(size));
    assert.equal(headers.get('authorization'), 'Bearer fixture');
    assert.equal(headers.get('content-type'), 'application/octet-stream');
    assert.equal(upload.signal, init.signal);
    assert.equal(upload.body, init.body);
    assert.equal((await new Response(upload.body).arrayBuffer()).byteLength, size);
  }
  const download = { headers: { range: 'bytes=17-' } };
  assert.equal(electronUploadInit(download), download);
});

const build = { sourceCommit: 'a'.repeat(40), appVersion: '0.1.0' };
const bytes = 'frozen fixture input';
const digest = createHash('sha256').update(bytes).digest('hex');
const metadata = { file_object_id: fileId, sha256: digest, size_bytes: Buffer.byteLength(bytes), media_type: 'application/octet-stream' };
const target = { id: deployment, name: 'Hermes', harness: 'hermes', organization_id: org, project_id: project,
  session_id: session, configuration_revision_id: revision, deployment_revision_id: revision,
  input_snapshot_id: revision, budget_policy_id: revision, can_submit: true, can_upload: true };
const handshake = { platform_id: org, platform_epoch: revision, ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] };

const limited = () => Response.json({code:'QUOTA_EXCEEDED'}, {
  status:429, headers:{'x-harniqo-limit-scope':'organization-requests'},
});

for (const lostStage of ['prepare', 'put', 'complete', 'snapshot', 'submit']) {
  test(`file submit preserves the exact input and idempotency when ${lostStage} acknowledgement is lost`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'harniqo-workbench-test-'));
    const source = path.join(directory, 'input.txt');
    let failed = false, accepted = false, submissions = 0, snapshots = 0, lookups = 0;
    const keys = new Map<string, string>();
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, origin);
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.credentials, 'omit');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture');
      const checkKey = (stage: string) => {
        const value = new Headers(init?.headers).get('idempotency-key');
        assert.ok(value);
        if (keys.has(stage)) assert.equal(value, keys.get(stage)); else keys.set(stage, value);
      };
      const response = (stage: string, body: object, status = 200) => {
        if (stage === lostStage && !failed) { failed = true; throw new TypeError('lost acknowledgement'); }
        return Response.json(body, { status });
      };
      if (url.pathname === '/v1/handshakes') return Response.json(handshake);
      if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [target] });
      if (url.pathname === `${base}/uploads`) {
        checkKey('prepare');
        assert.deepEqual(JSON.parse(String(init?.body)), { purpose: 'input', filename: 'input.txt',
          sha256: digest, size_bytes: metadata.size_bytes, media_type: metadata.media_type });
        return response('prepare', { upload_id: uploadId, upload_path: `/v1/transfer/uploads/${uploadId}/content`,
          expires_at: new Date(Date.now() + 300_000).toISOString(), maximum_size_bytes: 64 * 1024 * 1024 }, 201);
      }
      if (url.pathname === `/v1/transfer/uploads/${uploadId}/content`) {
        assert.equal(init?.method, 'PUT');
        assert.equal(new Headers(init.headers).get('content-length'), String(metadata.size_bytes));
        assert.equal(await new Response(init.body).text(), bytes);
        if (lostStage === 'put' && !failed) { failed = true; throw new TypeError('lost acknowledgement'); }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === `${base}/uploads/${uploadId}/complete`) {
        assert.deepEqual(JSON.parse(String(init?.body)), { sha256: digest, size_bytes: metadata.size_bytes });
        return response('complete', { upload_id: uploadId, state: 'ready', file: metadata, verified_at: new Date().toISOString() });
      }
      if (url.pathname === `${base}/input-snapshots`) {
        checkKey('snapshot'); snapshots++;
        assert.deepEqual(JSON.parse(String(init?.body)), { upload_ids: [uploadId] });
        return response('snapshot', { id: snapshotId, files: [{ ...metadata, filename: 'input.txt' }] }, 201);
      }
      if (url.pathname === `${base}/sessions/${session}/runs`) {
        checkKey('submit'); submissions++; accepted = true;
        assert.equal(JSON.parse(String(init?.body)).input_snapshot_id, snapshotId);
        return response('submit', { run_id: runId, initial_state: 'accepted' }, 202);
      }
      if (url.pathname.endsWith('/run-submissions:lookup')) {
        assert.ok(accepted);
        checkKey('submit');
        if (++lookups===1 && lostStage==='submit') return limited();
        return Response.json({ run_id: runId, initial_state: 'accepted' });
      }
      assert.fail(`unexpected path: ${url.pathname}`);
    };
    const workspace = new DesktopWorkbench(origin, 'fixture', Date.now() + 60_000, transport, build);
    try {
      await writeFile(source, bytes);
      assert.equal((await workspace.list()).ok, true);
      const selected = await workspace.chooseFiles(deployment, async () => [source]);
      assert.equal(selected.ok, true); if (!selected.ok) return;
      const handles = selected.files.map(file => file.handle);
      await writeFile(source, 'source changed after selection');
      assert.deepEqual(await workspace.start(deployment, 'read input', key, handles), { ok: false, error: 'business_unavailable' });
      const stage = lostStage === 'put' ? 'transfer' : lostStage === 'complete' ? 'verify' : lostStage;
      assert.deepEqual(await workspace.readUpload(key), { ok: true, progress: {
        stage, total: 1, verified: ['snapshot','submit'].includes(lostStage) ? 1 : 0, canEdit: lostStage !== 'submit',
      } });
      if (accepted) {
        assert.deepEqual(await workspace.start(deployment, 'read input', key, handles),
          {ok:false,error:'organization_rate_limited'});
        assert.deepEqual(await workspace.editUpload(key), { ok: false, error: 'file_selection_busy' });
      }
      assert.deepEqual(await workspace.start(deployment, 'different text', key, handles), { ok: false, error: 'idempotency_conflict' });
      assert.deepEqual(await workspace.removeFile(handles[0]), { ok: false, error: 'file_selection_busy' });
      assert.deepEqual(await workspace.start(deployment, 'read input', key, handles), {
        ok: true, run: { id: runId, deploymentId: deployment, state: 'accepted' },
      });
      assert.equal(lookups, lostStage === 'submit' ? 2 : 0);
      assert.deepEqual(await workspace.start(deployment, 'read input', key, handles), {
        ok: true, run: { id: runId, deploymentId: deployment, state: 'accepted' },
      }, 'a lost renderer acknowledgement can still recover after frozen files are cleaned');
      assert.equal(submissions, 1);
      assert.equal(lookups, lostStage === 'submit' ? 3 : 1);
      assert.equal(snapshots, lostStage === 'snapshot' ? 2 : 1);
      assert.deepEqual(await workspace.clearFiles(), { ok: true, files: [] });
    } finally { workspace.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

test('no file dialog without actual target capability; no renderer supplied paths or foreign handles', async () => {
  const workspace = new DesktopWorkbench(origin, 'fixture', Date.now() + 60_000, async input =>
    String(input).endsWith('/v1/handshakes') ? Response.json(handshake) : Response.json({ deployments: [{ ...target, can_upload: false }] }), build);
  try {
    await workspace.list();
    assert.deepEqual(await workspace.chooseFiles(deployment, async () => assert.fail('must not open dialog')), { ok: false, error: 'files_unavailable' });
    assert.deepEqual(await workspace.start(deployment, 'input', key, ['/etc/passwd']), { ok: false, error: 'invalid_workbench_input' });
    assert.deepEqual(await workspace.removeFile('/etc/passwd'), { ok: false, error: 'invalid_workbench_input' });
  } finally { workspace.close(); }
});

test('server upload URLs cannot redirect the credential or chosen input off origin', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'harniqo-workbench-test-'));
  const source = path.join(directory, 'input.txt');
  const workspace = new DesktopWorkbench(origin, 'fixture', Date.now() + 60_000, async input => {
    const url = new URL(String(input)); assert.equal(url.origin, origin);
    if (url.pathname === '/v1/handshakes') return Response.json(handshake);
    if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [target] });
    assert.equal(url.pathname, `${base}/uploads`);
    return Response.json({ upload_id: uploadId, upload_path: 'https://attacker.invalid/content', expires_at: new Date().toISOString(), maximum_size_bytes: 1024 }, { status: 201 });
  }, build);
  try {
    await writeFile(source, bytes); await workspace.list();
    const selection = await workspace.chooseFiles(deployment, async () => [source]);
    assert.ok(selection.ok); if (!selection.ok) return;
    assert.deepEqual(await workspace.start(deployment, 'input', key, selection.files.map(file => file.handle)), { ok: false, error: 'invalid_workbench_response' });
  } finally { workspace.close(); await rm(directory, { recursive: true, force: true }); }
});

test('artifact identity is checked before save; download reauthorizes and stores only verified bytes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'harniqo-workbench-test-'));
  const destination = path.join(directory, 'result.txt');
  let wrongOwner = false, corrupt = false, downloads = 0, displayName = 'result.txt';
  let failure: (() => Response) | undefined;
  const workspace = new DesktopWorkbench(origin, 'fixture', Date.now() + 60_000, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture');
    if (url.pathname === '/v1/handshakes') return Response.json(handshake);
    if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [target] });
    if (url.pathname.endsWith(`/sessions/${session}/runs`)) return Response.json({ run_id: runId, initial_state: 'accepted' }, { status: 202 });
    if (url.pathname.endsWith(`/runs/${runId}/artifacts`)) return Response.json({ artifacts: [{ id: artifactId,
      scope: { organization_id: org, project_id: wrongOwner ? revision : project }, state: 'ready',
      owner: { kind: 'agent_attempt', run_id: runId, attempt_id: revision }, file: metadata,
      display_name: displayName, published_at: new Date().toISOString() }] });
    assert.equal(url.pathname, `${base}/artifacts/${artifactId}/content`); downloads++;
    if (failure) return failure();
    return new Response(corrupt ? 'invalid' : bytes);
  }, build);
  try {
    await workspace.list(); await workspace.start(deployment, 'text only', key);
    wrongOwner = true;
    let renders = 0;
    const preview = (sha = digest) => workspace.previewArtifact(runId,artifactId,sha,1,async (content,format,page) => {
      renders++;
      assert.equal(new TextDecoder().decode(content),bytes);
      assert.equal(format,'text');
      assert.equal(page,1);
      return { kind:'text', text:bytes, label:'UTF-8', pages:1 };
    });
    assert.deepEqual(await preview(),{ok:false,error:'invalid_workbench_response'});
    const selected = () => ({attemptId:revision,sha256:digest,name:displayName});
    assert.deepEqual(await workspace.saveArtifact(runId, artifactId, async () => assert.fail('foreign artifact must never open save'),selected()), { ok: false, error: 'invalid_workbench_response' });
    wrongOwner = false;
    for (displayName of ['../outside', 'CON.txt', 'a\u202etxt', 'a\ud800', '文'.repeat(256)]) {
      assert.deepEqual(await workspace.artifacts(runId), { ok: false, error: 'invalid_workbench_response' });
    }
    for (displayName of ['报告?.txt', '文'.repeat(100) + '.txt', '🚀'.repeat(251) + '.txt']) {
      const list = await workspace.artifacts(runId);
      assert.ok(list.ok);
      assert.equal(list.artifacts[0]?.name, displayName);
      assert.equal(list.artifacts[0]?.attemptId, revision);
      assert.equal(list.artifacts[0]?.runId, runId);
      assert.deepEqual(await workspace.saveArtifact(runId, artifactId, async name => {
        assert.equal(suggestedDownload(name), 'download.bin');
        return undefined;
      },selected()), { ok: true, saved: false });
    }
    displayName = 'result.txt';
    assert.deepEqual(await preview('0'.repeat(64)),{ok:false,error:'history_not_found'});
    let opened = false;
    const deny = async () => { opened=true; return undefined; };
    for (const ref of [undefined,null,{}]) {
      assert.deepEqual(await workspace.saveArtifact(runId,artifactId,deny,ref),{ok:false,error:'invalid_workbench_input'});
    }
    for (const change of [{sha256:'0'.repeat(64)},{attemptId:runId},{name:'result.exe'}]) {
      assert.deepEqual(await workspace.saveArtifact(runId,artifactId,deny,{...selected(),...change}),{ok:false,error:'history_not_found'});
    }
    assert.equal(opened,false);
    assert.equal(downloads,0);
    assert.deepEqual(await preview(),{ok:true,preview:{kind:'text',text:bytes,label:'UTF-8',pages:1}});
    assert.deepEqual(await workspace.saveArtifact(runId, artifactId, async (name,input) => { assert.equal(input,false); assert.equal(name, 'result.txt'); return destination; },selected()), { ok: true, saved: true });
    assert.equal(await readFile(destination, 'utf8'), bytes);
    corrupt = true;
    assert.deepEqual(await preview(),{ok:false,error:'download_integrity_failed'});
    assert.equal(renders,1);
    assert.deepEqual(await workspace.saveArtifact(runId, artifactId, async () => destination,selected()), { ok: false, error: 'download_integrity_failed' });
    assert.equal(await readFile(destination, 'utf8'), bytes); assert.equal(downloads, 4);
    for (const [error, response] of [
      ['history_not_found', () => Response.json({ code:'NOT_FOUND' }, {status:404})],
      ['files_unavailable', () => new Response(null, {status:404})],
      ['access_denied', () => Response.json({ code:'FORBIDDEN' }, {status:403})],
      ['download_unavailable', () => Response.json({ code:'UPSTREAM_UNAVAILABLE' }, {status:503})],
      ['download_unavailable', () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('partial')); },
        pull(controller) { controller.error(new TypeError('terminated')); },
      }))],
    ] as const) {
      failure = response;
      assert.deepEqual(await preview(), {ok:false,error});
      assert.equal(renders,1);
      assert.deepEqual(await workspace.saveArtifact(runId, artifactId, async () => destination,selected()), {ok:false,error});
      assert.equal(await readFile(destination,'utf8'),bytes);
      assert.deepEqual(await readdir(directory),['result.txt']);
    }
  } finally { workspace.close(); await rm(directory, { recursive: true, force: true }); }
});

test('attachment names must be unique within a snapshot before any file is read or uploaded', async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'harniqo-names-'));
  const workspace=new DesktopWorkbench(origin,'fixture',Date.now()+60_000,async input=>{
    if (String(input).endsWith('/v1/handshakes')) return Response.json(handshake);
    assert.equal(new URL(String(input)).pathname,'/v1/workbench/deployments');
    return Response.json({deployments:[target]});
  },build);
  t.after(async()=>{workspace.close();await rm(dir,{recursive:true,force:true});});
  const first=path.join(dir,'Café.TXT');
  const second=path.join(dir,'other','cafe\u0301.txt');
  const other=path.join(dir,'new.txt');
  await fs.promises.mkdir(path.dirname(second));
  await writeFile(first,'first');
  await writeFile(second,'second');
  await writeFile(other,'other');
  assert.ok((await workspace.list()).ok);
  const pick=(...paths:string[])=>workspace.chooseFiles(deployment,async()=>paths);
  const conflict={ok:false,error:'duplicate_file_name',duplicateName:path.basename(second)};
  assert.deepEqual(await pick(first,second),conflict);
  assert.deepEqual(await pick(),{ok:true,files:[]});
  const kept=await pick(first);
  assert.ok(kept.ok);
  assert.deepEqual(await pick(first),{...conflict,duplicateName:path.basename(first)});
  assert.deepEqual(await pick(other,second),conflict);
  assert.deepEqual(await pick(path.join(dir,'not-read.txt'),second),conflict);
  assert.deepEqual(await pick(),kept);
  assert.deepEqual(await workspace.removeFile(kept.files[0]!.handle),{ok:true,files:[]});
  const retry=await pick(other,second);
  assert.ok(retry.ok);
  assert.deepEqual(retry.files.map(f=>f.name),[path.basename(other),path.basename(second)]);
});

test('directory changes retire an open picker without losing already selected files',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'harniqo-picker-'));
  const existing=path.join(directory,'已有 文件.txt');
  const incoming=path.join(directory,'新增 文件.txt');
  let current=target;
  const workspace=new DesktopWorkbench(origin,'fixture',Date.now()+60_000,async input=>
    String(input).endsWith('/v1/handshakes')?Response.json(handshake):Response.json({deployments:[current]}),build);
  const reload=async (change:Partial<typeof target>)=>{
    current={...target,...change};
    assert.ok((await workspace.list()).ok);
  };
  try {
    await writeFile(existing,'retained');
    await writeFile(incoming,'new');
    await reload({});
    const kept=await workspace.chooseFiles(deployment,async()=>[existing]);
    assert.ok(kept.ok);
    for(const change of [{can_submit:false},{session_id:runId},{can_upload:false},{project_id:fileId}]) {
      const result=await workspace.chooseFiles(deployment,async()=>{
        await reload(change);
        await reload({});
        return [path.join(directory,'must-not-read.txt')];
      });
      assert.deepEqual(result,{ok:false,error:'deployment_changed'});
      assert.deepEqual(await workspace.chooseFiles(deployment,async()=>[]),kept);
    }
    const open=fs.promises.open;
    let interrupted=false;
    t.mock.method(fs.promises,'open',async (...args:Parameters<typeof open>)=>{
      const handle=await open(...args);
      if(args[0]===incoming&&!interrupted) {
        interrupted=true;
        await reload({can_submit:false});
      }
      return handle;
    });
    assert.deepEqual(await workspace.chooseFiles(deployment,async()=>[incoming]),{ok:false,error:'deployment_changed'});
    assert.ok(interrupted);
    await reload({});
    assert.deepEqual(await workspace.chooseFiles(deployment,async()=>[]),kept);
    const selection=await workspace.chooseFiles(deployment,async()=>{await reload({});return [incoming];});
    assert.ok(selection.ok);
    assert.deepEqual(selection.files.map(f=>f.name),['已有 文件.txt','新增 文件.txt']);
  } finally {
    workspace.close();
    await rm(directory,{recursive:true,force:true});
  }
});

test('sign-out during the native picker prevents reading selected paths and clears the session', async () => {
  const workspace = new DesktopWorkbench(origin, 'fixture', Date.now() + 60_000, async input =>
    String(input).endsWith('/v1/handshakes') ? Response.json(handshake) : Response.json({ deployments: [target] }), build);
  await workspace.list();
  assert.deepEqual(await workspace.chooseFiles(deployment, async () => { workspace.close(); return ['/must-not-read']; }),
    { ok: false, error: 'sign_in_required' });
  assert.deepEqual(await workspace.clearFiles(), { ok: false, error: 'sign_in_required' });
});

test('completion permits slow object verification beyond the metadata deadline', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'harniqo-workbench-test-'));
  const source = path.join(directory, 'input.txt');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('deadline', 'TimeoutError')), milliseconds);
    return controller.signal;
  });
  let completed = false;
  const workspace = new DesktopWorkbench(origin, 'fixture', Date.now() + 60_000, async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/v1/handshakes') return Response.json(handshake);
    if (pathname === '/v1/workbench/deployments') return Response.json({ deployments: [target] });
    if (pathname === `${base}/uploads`) return Response.json({ upload_id: uploadId,
      upload_path: `/v1/transfer/uploads/${uploadId}/content`, expires_at: new Date(Date.now() + 60_000).toISOString(),
      maximum_size_bytes: 64 * 1024 * 1024 }, { status: 201 });
    if (pathname === `/v1/transfer/uploads/${uploadId}/content`) {
      assert.equal(await new Response(init?.body).text(), bytes);
      return new Response(null, { status: 204 });
    }
    if (pathname.endsWith(`/uploads/${uploadId}/complete`)) {
      t.mock.timers.tick(9000);
      init?.signal?.throwIfAborted();
      completed = true;
      return Response.json({ upload_id: uploadId, state: 'ready', file: metadata, verified_at: new Date().toISOString() });
    }
    if (pathname.endsWith('/input-snapshots')) return Response.json({ id: snapshotId, files: [{ ...metadata, filename: 'input.txt' }] }, { status: 201 });
    assert.equal(pathname, `${base}/sessions/${session}/runs`);
    return Response.json({ run_id: runId, initial_state: 'accepted' }, { status: 202 });
  }, build);
  try {
    await writeFile(source, bytes); await workspace.list();
    const selection = await workspace.chooseFiles(deployment, async () => [source]);
    assert.ok(selection.ok); if (!selection.ok) return;
    assert.equal((await workspace.start(deployment, 'input', key, selection.files.map(file => file.handle))).ok, true);
    assert.ok(completed);
  } finally { workspace.close(); t.mock.restoreAll(); t.mock.timers.reset(); await rm(directory, { recursive: true, force: true }); }
});

for (const stage of ['prepare', 'transfer']) {
  test(`expired ${stage} returns a terminal file error and releases selections for replacement`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'harniqo-workbench-test-'));
    const source = path.join(directory, 'input.txt');
    const workspace = new DesktopWorkbench(origin, 'fixture', Date.now() + 60_000, async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/v1/handshakes') return Response.json(handshake);
      if (pathname === '/v1/workbench/deployments') return Response.json({ deployments: [target] });
      if (stage === 'transfer' && pathname === `${base}/uploads`) return Response.json({ upload_id: uploadId,
        upload_path: `/v1/transfer/uploads/${uploadId}/content`, expires_at: new Date(Date.now() - 1).toISOString(),
        maximum_size_bytes: 64 * 1024 * 1024 }, { status: 201 });
      if (stage === 'transfer') {
        assert.equal(pathname, `/v1/transfer/uploads/${uploadId}/content`);
        await new Response(init?.body).arrayBuffer();
      } else assert.equal(pathname, `${base}/uploads`);
      return Response.json({ code: 'UPLOAD_EXPIRED', retry_class: 'never' }, { status: 410 });
    }, build);
    try {
      await writeFile(source, bytes); await workspace.list();
      const selection = await workspace.chooseFiles(deployment, async () => [source]);
      assert.ok(selection.ok); if (!selection.ok) return;
      const handles = selection.files.map(file => file.handle);
      assert.deepEqual(await workspace.start(deployment, 'input', key, handles), { ok: false, error: 'upload_expired' });
      assert.deepEqual(await workspace.removeFile(handles[0]), { ok: true, files: [] });
      const replacement = await workspace.chooseFiles(deployment, async () => [source]);
      assert.ok(replacement.ok); if (!replacement.ok) return;
      assert.notEqual(replacement.files[0]!.handle, handles[0]);
      assert.deepEqual(await workspace.clearFiles(), { ok: true, files: [] });
    } finally { workspace.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

test('upload quota and request limits preserve verified inputs through a rejected Run submission', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'harniqo-upload-quota-'));
  const first = path.join(directory,'first.txt'), second = path.join(directory,'second.txt');
  const secondId = '00000000-0000-4000-8000-000000000010';
  const stored = [{...metadata,filename:'first.txt'}, {...metadata,filename:'second.txt',file_object_id:secondId}];
  const prepared: string[] = [], transfers: string[] = [];
  let retryKey: string | null = null, starts = 0, snapshots = 0;
  const workspace = new DesktopWorkbench(origin,'fixture',Date.now()+60_000,async (input,init) => {
    const route = new URL(String(input)).pathname;
    if (route === '/v1/handshakes') return Response.json(handshake);
    if (route === '/v1/workbench/deployments') return Response.json({deployments:[target]});
    if (route === base+'/uploads') {
      const {filename} = JSON.parse(String(init?.body));
      prepared.push(filename);
      const id = filename === 'first.txt' ? uploadId : secondId;
      if (id === secondId) {
        const requestKey = new Headers(init?.headers).get('idempotency-key');
        assert.ok(requestKey);
        if (!retryKey) {
          retryKey = requestKey;
          return Response.json({code:'QUOTA_EXCEEDED'}, {status:429});
        }
        assert.equal(requestKey,retryKey);
        if (prepared.length===3) return limited();
      }
      return Response.json({upload_id:id,upload_path:'/v1/transfer/uploads/'+id+'/content',
        expires_at:new Date(Date.now()+60_000).toISOString(),maximum_size_bytes:64*1024*1024},{status:201});
    }
    for (const [index,id] of [uploadId,secondId].entries()) {
      if (route === '/v1/transfer/uploads/'+id+'/content') {
        assert.equal(await new Response(init?.body).text(),bytes);
        transfers.push(id);
        return new Response(null,{status:204});
      }
      if (route === base+'/uploads/'+id+'/complete') return Response.json({
        upload_id:id,state:'ready',file:stored[index],verified_at:new Date().toISOString()});
    }
    if (route === base+'/input-snapshots') {
      assert.deepEqual(JSON.parse(String(init?.body)).upload_ids,[uploadId,secondId]);
      snapshots++;
      return Response.json({id:snapshotId,files:stored},{status:201});
    }
    assert.equal(route,base+'/sessions/'+session+'/runs');
    assert.partialDeepStrictEqual(JSON.parse(String(init?.body)),{prompt:'分析两个附件',input_snapshot_id:snapshotId});
    if (++starts===1) return limited();
    return Response.json({run_id:runId,initial_state:'accepted'},{status:202});
  },build);
  try {
    await Promise.all([writeFile(first,bytes),writeFile(second,bytes)]);
    assert.ok((await workspace.list()).ok);
    const files = await workspace.chooseFiles(deployment, async () => [first,second]);
    assert.ok(files.ok);
    const send = () => workspace.start(deployment,'分析两个附件',key,files.files.map(f=>f.handle),session);
    assert.deepEqual(await send(),{ok:false,error:'upload_quota_exceeded'});
    assert.equal(starts,0);
    assert.deepEqual(await workspace.readUpload(key),{ok:true,progress:{stage:'prepare',total:2,verified:1,canEdit:true}});
    await writeFile(second,'changed on disk');
    assert.deepEqual(await send(),{ok:false,error:'organization_rate_limited'});
    assert.deepEqual(await workspace.readUpload(key),{ok:true,progress:{stage:'prepare',total:2,verified:1,canEdit:true}});
    assert.equal(starts,0);
    assert.deepEqual(await send(),{ok:false,error:'organization_rate_limited'});
    assert.deepEqual(await workspace.readUpload(key),{ok:true,progress:{stage:'snapshot',total:2,verified:2,canEdit:true}});
    assert.equal(starts,1);
    assert.ok((await send()).ok);
    assert.deepEqual(prepared,['first.txt','second.txt','second.txt','second.txt']);
    assert.deepEqual(transfers,[uploadId,secondId]);
    assert.equal(snapshots,1);
    assert.equal(starts,2);
  } finally { workspace.close(); await rm(directory,{recursive:true,force:true}); }
});

test('returning to an interrupted draft preserves frozen bytes and is blocked while a request is in flight', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'harniqo-draft-'));
  const source = path.join(directory, 'input.txt');
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let attempts = 0;
  const workspace = new DesktopWorkbench(origin, 'fixture', Date.now() + 60000, async (url, init) => {
    if (String(url).endsWith('/v1/handshakes')) return Response.json(handshake);
    if (new URL(String(url)).pathname === '/v1/workbench/deployments') return Response.json({ deployments: [target] });
    assert.ok(String(url).endsWith('/uploads'));
    assert.equal(JSON.parse(String(init?.body)).sha256, digest);
    attempts++;
    await pending;
    throw new TypeError('connection lost');
  }, build);
  try {
    await writeFile(source, bytes);
    assert.ok((await workspace.list()).ok);
    const selected = await workspace.chooseFiles(deployment, async () => [source]);
    assert.ok(selected.ok);
    const handles = selected.files.map(file => file.handle);
    const first = workspace.start(deployment, 'original', key, handles);
    assert.deepEqual(await workspace.editUpload(key), {ok:false,error:'file_selection_busy'});
    release();
    assert.deepEqual(await first, {ok:false,error:'business_unavailable'});
    assert.deepEqual(await workspace.editUpload(key), selected);
    await writeFile(source, 'changed on disk');
    assert.deepEqual(await workspace.start(deployment, 'edited', key+'2', handles), {ok:false,error:'business_unavailable'});
    assert.equal(attempts, 2);
    assert.deepEqual(await workspace.editUpload(key+'2'), selected);
    assert.deepEqual(await workspace.clearFiles(), {ok:true,files:[]});
  } finally { release(); workspace.close(); await rm(directory,{recursive:true,force:true}); }
});

test('submitted inputs stay bound to the listed run and snapshot and must verify before preview or save',async()=>{
  const directory=await mkdtemp(path.join(tmpdir(),'harniqo-workbench-test-'));
  const destination=path.join(directory,'brief.txt');
  const route=`${base}/runs/${runId}/inputs`;
  const scope={organization_id:org,project_id:project};
  const file={...metadata,filename:'brief.txt'};
  const bound={snapshotId,sha256:digest};
  let snapshot={id:snapshotId,files:[file]};
  let current=runId,corrupt=false,downloads=0;
  let removedOnResume=false;
  const ranges:(string|null)[]=[];
  const workspace=new DesktopWorkbench(origin,'fixture',Date.now()+60_000,async(input,init)=>{
    const url=new URL(String(input));
    assert.equal(url.origin,origin);
    assert.equal(init?.redirect,'error');
    if(url.pathname==='/v1/handshakes') return Response.json(handshake);
    if(url.pathname==='/v1/workbench/deployments') return Response.json({deployments:[target]});
    if(url.pathname.endsWith(`/sessions/${session}/runs`)) return Response.json({run_id:runId,initial_state:'accepted'},{status:202});
    if(url.pathname===route) return Response.json({run_id:current,scope,snapshot});
    assert.equal(url.pathname,route+'/'+fileId+'/content');
    downloads++;
    if(removedOnResume) {
      const range=new Headers(init?.headers).get('range');
      ranges.push(range);
      if(range) return Response.json({code:'NOT_FOUND'},{status:404});
      return new Response(bytes.slice(0,7),{headers:{
        etag:'"'+digest+'"','accept-ranges':'bytes','content-length':String(metadata.size_bytes),
      }});
    }
    return new Response(corrupt?'damaged':bytes);
  },build);
  try {
    assert.equal((await workspace.inputs(runId)).ok,false);
    await workspace.list();
    await workspace.start(deployment,'read attachment',key);
    assert.deepEqual(await workspace.inputs(runId),{ok:true,files:[{...bound,runId,id:fileId,name:file.filename,
      sizeBytes:metadata.size_bytes,mediaType:metadata.media_type}]});
    current=revision;
    assert.equal((await workspace.inputs(runId)).ok,false);
    current=runId;
    scope.project_id=revision;
    assert.equal((await workspace.inputs(runId)).ok,false);
    scope.project_id=project;
    snapshot.files=[file,file];
    assert.equal((await workspace.inputs(runId)).ok,false);
    snapshot={id:revision,files:[file]};
    const deny=async()=>assert.fail('stale file cannot open save dialog');
    assert.deepEqual(await workspace.saveArtifact(runId,fileId,deny,bound),{ok:false,error:'history_not_found'});
    snapshot.id=snapshotId;
    assert.deepEqual(await workspace.saveArtifact(runId,fileId,deny,{...bound,sha256:'0'.repeat(64)}),
      {ok:false,error:'history_not_found'});
    assert.equal(downloads,0);
    let rendered=0;
    const preview=()=>workspace.previewArtifact(runId,fileId,digest,1,async(content,format)=>{
      assert.equal(format,'text');rendered++;
      return {kind:'text',text:new TextDecoder().decode(content),label:'UTF-8',pages:1};
    },bound);
    assert.deepEqual(await preview(),{ok:true,preview:{kind:'text',text:bytes,label:'UTF-8',pages:1}});
    corrupt=true;
    assert.deepEqual(await preview(),{ok:false,error:'download_integrity_failed'});
    assert.equal(rendered,1);
    assert.deepEqual(await workspace.saveArtifact(runId,fileId,async()=>destination,bound),{ok:false,error:'download_integrity_failed'});
    await assert.rejects(readFile(destination),{code:'ENOENT'});
    corrupt=false;
    assert.deepEqual(await workspace.saveArtifact(runId,fileId,async()=>destination,bound),{ok:true,saved:true});
    assert.equal(await readFile(destination,'utf8'),bytes);
    removedOnResume=true;
    await writeFile(destination,'existing local file');
    assert.deepEqual(await preview(),{ok:false,error:'history_not_found'});
    assert.equal(rendered,1);
    assert.deepEqual(await workspace.saveArtifact(runId,fileId,async()=>destination,bound),{ok:false,error:'history_not_found'});
    assert.deepEqual(ranges,[null,'bytes=7-',null,'bytes=7-']);
    assert.equal(await readFile(destination,'utf8'),'existing local file');
    assert.deepEqual(await readdir(directory),['brief.txt']);
  } finally { workspace.close();await rm(directory,{recursive:true,force:true}); }
});

test('a partial download resumes once against the exact artifact, including a fresh authorization check', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'harniqo-range-'));
  const destination = path.join(directory, 'result.txt');
  const reference = { attemptId: revision, sha256: digest, name: 'result.txt' };
  const etag = '"' + digest + '"';
  const range = 'bytes 7-' + (bytes.length - 1) + '/' + bytes.length;
  let mode = 'recover';
  const seen: string[] = [];
  const workspace = new DesktopWorkbench(origin,'fixture',Date.now()+60_000,async (input,init) => {
    const url = new URL(String(input));
    if (url.pathname === '/v1/handshakes') return Response.json(handshake);
    if (url.pathname === '/v1/workbench/deployments') return Response.json({deployments:[target]});
    if (url.pathname.endsWith('/runs')) return Response.json({run_id:runId,initial_state:'accepted'},{status:202});
    if (url.pathname.endsWith('/artifacts')) return Response.json({artifacts:[{
      id:artifactId, scope:{organization_id:org,project_id:project},state:'ready',
      owner:{kind:'agent_attempt',run_id:runId,attempt_id:revision},file:metadata,
      display_name:reference.name,published_at:new Date().toISOString(),
    }]});
    assert.equal(url.href,origin+base+'/artifacts/'+artifactId+'/content');
    const request = new Headers(init?.headers);
    assert.equal(request.get('authorization'),'Bearer fixture');
    assert.equal(init?.redirect,'error');
    seen.push(request.get('range') ?? 'full');
    if (!request.has('range')) {
      assert.equal(request.has('if-range'),false);
      let sent = false;
      return new Response(new ReadableStream({
        pull(controller) {
          if (!sent) { sent = true; controller.enqueue(Buffer.from(bytes.slice(0,7))); }
          else if (mode === 'short') controller.close();
          else controller.error(new TypeError('connection interrupted'));
        },
      }, {highWaterMark:0}),{headers:{etag,'accept-ranges':'bytes','content-length':String(bytes.length)}});
    }
    assert.equal(request.get('if-range'),etag);
    if (mode === 'revoked') return Response.json({ code:'FORBIDDEN' },{status:403});
    if (mode === 'ignored') return new Response(bytes);
    const headers = {'content-range': mode === 'wrong-offset' ? 'bytes 8-19/20' : range,
      'content-length': String(bytes.length - 7), etag: mode === 'changed' ? '"changed"' : etag};
    const tail = mode === 'corrupt' ? 'X'+bytes.slice(8) : mode === 'truncated' ? bytes.slice(7,-1) : bytes.slice(7);
    return new Response(tail, {status:206,headers});
  },build);
  try {
    await workspace.list();
    assert.ok((await workspace.start(deployment,'read',key)).ok);
    const save = () => workspace.saveArtifact(runId,artifactId,async()=>destination,reference);
    assert.deepEqual(await save(),{ok:true,saved:true});
    assert.equal(await readFile(destination,'utf8'),bytes);
    assert.deepEqual(seen.splice(0),['full','bytes=7-']);
    mode = 'short';
    let rendered = 0;
    const preview = () => workspace.previewArtifact(runId,artifactId,digest,1,async content => {
      assert.equal(new TextDecoder().decode(content),bytes);
      rendered++;
      return { kind:'text', text:bytes, label:'UTF-8', pages:1 };
    });
    assert.ok((await preview()).ok);
    assert.deepEqual(seen.splice(0),['full','bytes=7-']);
    await writeFile(destination,'untouched');
    for (mode of ['revoked','ignored','wrong-offset','changed','corrupt','truncated']) {
      for (const load of [save,preview]) {
        const result=await load();
        assert.equal(result.ok,false,mode);
        if (mode==='revoked') assert.deepEqual(result,{ok:false,error:'access_denied'});
        assert.deepEqual(seen.splice(0),['full','bytes=7-']);
      }
      assert.equal(await readFile(destination,'utf8'),'untouched');
      assert.deepEqual(await readdir(directory),['result.txt']);
    }
    assert.equal(rendered,1);
  } finally { workspace.close(); await rm(directory,{recursive:true,force:true}); }
});

test('a slow interrupted PUT bounds read-ahead and retries the frozen attachment without a second Run', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'harniqo-slow-upload-'));
  const source = path.join(dir, 'large.bin');
  const size = 64 * 1024 * 1024;
  const streams = t.mock.method(fs,'createReadStream');
  let puts = 0, starts = 0, prepared = 0, readAhead = -1;
  const file = { ...metadata, size_bytes:size, sha256:'' };
  const workspace = new DesktopWorkbench(origin,'fixture',Date.now()+60_000,async (input,init) => {
    const url = new URL(String(input));
    if (url.pathname === '/v1/handshakes') return Response.json(handshake);
    if (url.pathname === '/v1/workbench/deployments') return Response.json({deployments:[target]});
    if (url.pathname === base+'/uploads') {
      prepared++;
      file.sha256 = JSON.parse(String(init?.body)).sha256;
      return Response.json({upload_id:uploadId,upload_path:'/v1/transfer/uploads/'+uploadId+'/content',
        expires_at:new Date(Date.now()+300_000).toISOString(),maximum_size_bytes:size},{status:201});
    }
    if (init?.method === 'PUT') {
      puts++;
      assert.equal(url.pathname,'/v1/transfer/uploads/'+uploadId+'/content');
      assert.ok(init.body instanceof ReadableStream);
      const reader = init.body.getReader();
      if (puts === 1) {
        const first = await reader.read();
        assert.ok(first.value);
        const stream = streams.mock.calls.at(-1)!.result!;
        if (!stream.isPaused() && !stream.readableEnded) {
          const signal = AbortSignal.timeout(5000);
          await Promise.race([once(stream,'pause',{signal}),once(stream,'end',{signal})]);
        }
        await new Promise(resolve=>setTimeout(resolve,200));
        readAhead = stream.bytesRead - first.value.byteLength;
        await reader.cancel();
        throw new TypeError('interrupted upload');
      }
      const hash = createHash('sha256');
      let received = 0;
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        received += part.value.byteLength;
        hash.update(part.value);
      }
      assert.equal(received,size);
      assert.equal(hash.digest('hex'),file.sha256);
      return new Response(null,{status:204});
    }
    if (url.pathname.endsWith('/complete')) return Response.json({upload_id:uploadId,state:'ready',file,
      verified_at:new Date().toISOString()});
    if (url.pathname.endsWith('/input-snapshots')) return Response.json({id:snapshotId,
      files:[{...file,filename:'large.bin'}]},{status:201});
    assert.equal(url.pathname,base+'/sessions/'+session+'/runs');
    assert.equal(JSON.parse(String(init?.body)).input_snapshot_id,snapshotId);
    starts++;
    return Response.json({run_id:runId,initial_state:'accepted'},{status:202});
  },build);
  try {
    await writeFile(source,'frozen');
    await fs.promises.truncate(source,size);
    await workspace.list();
    const selection = await workspace.chooseFiles(deployment,async()=>[source]);
    assert.ok(selection.ok);
    const send = () => workspace.start(deployment,'upload',key,selection.files.map(item=>item.handle));
    assert.deepEqual(await send(),{ok:false,error:'business_unavailable'});
    assert.equal(starts,0);
    t.diagnostic('read-ahead after first chunk: '+readAhead+' bytes');
    assert.ok(readAhead >= 0 && readAhead <= 2 * 64 * 1024);
    await writeFile(source,'edited after interruption');
    assert.ok((await send()).ok);
    assert.deepEqual({puts,starts,prepared},{puts:2,starts:1,prepared:1});
  } finally { workspace.close(); await rm(dir,{recursive:true,force:true}); }
});

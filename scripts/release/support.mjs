import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pins from '../../deploy/workbench/runtime-support.json' with {type:'json'};
import { core } from '../../deploy/workbench/runtime-catalog.mjs';
import { openClawImages, openCodeImage, octopImage } from '../../apps/runner/hermes-connector/docker-authority.ts';
import { gatewayVersion } from '../../packages/adapters/openclaw/gateway.ts';
import { contractVersion } from '../../packages/contracts/compatibility.ts';
import schema from '../../packages/contracts/schemas/contract.schema.json' with {type:'json'};

const root=new URL('../../',import.meta.url);
const file=path=>new URL(path,root);
const json=path=>JSON.parse(readFileSync(file(path)));
const hash=data=>createHash('sha256').update(data).digest('hex');
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/u.test(value);
const capabilities=Object.keys(schema.$defs.RuntimeFeatures.properties);
const version=json('apps/desktop/package.json').version;

function adapterHash(name) {
  const path='packages/adapters/'+name+'/';
  const files=readdirSync(file(path)).filter(f=>f.endsWith('.ts') && !f.endsWith('.test.ts')).sort();
  assert.ok(files.includes('adapter.ts'));
  return hash(files.map(f=>f+' '+hash(readFileSync(file(path+f)))).join('\n'));
}

function checkPins() {
  const hermes=json('docs/operations/m407-hermes-response-label-2026-12-28.json').environment;
  assert.equal(hash(readFileSync(file('deploy/qualification/hermes/entrypoint.py'))),hermes.entrypoint_sha256,
    'Hermes entrypoint changed; check the candidate image and refresh its evidence');
  assert.equal(hash(readFileSync(file('deploy/qualification/hermes/transport_audit.py'))),hermes.transport_sha256,
    'Hermes transport changed; verify the model guard in a matching candidate');
  assert.equal(hash(readFileSync(file('deploy/qualification/hermes/Dockerfile'))),hermes.dockerfile_sha256);
  const acp=json('deploy/qualification/octop/acp-patched512-profile.json');
  const dsh=json('deploy/qualification/dsh/qualification-results.json').runtime;
  assert.equal(acp.inner.base_image_id,openCodeImage);
  const expected={
    hermes:[hermes.hermes,hermes.image],
    opencode:[acp.inner.version,openCodeImage],
    openclaw:[gatewayVersion,openClawImages[0]],
    octop:[json('deploy/qualification/octop/service.wheel-provenance.json')[0].version,octopImage],
    'octop-harness':[acp.outer.version,acp.outer.base_image_id,'SDK'],
    'octop-acp':[acp.outer.version,acp.image_id,'ACP'],
    dsh:[dsh.version,dsh.image_id,'SDK'],
  };
  const adapterVersion=json('apps/control-plane/package.json').version;
  assert.equal(json('packages/adapters/hermes/package.json').version,adapterVersion);
  assert.deepEqual(pins.map(p=>p.harness).sort(),Object.keys(expected).sort());
  for (const p of pins) {
    assert.deepEqual([p.harness_version,p.image_digest,...(p.experiment?[p.experiment]:[])],expected[p.harness]);
    assert.match(p.image_digest,/^sha256:[a-f0-9]{64}$/u);
    assert.ok(p.models.length && new Set(p.models).size===p.models.length);
    for (const model of p.models) assert.match(model,/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u);
    for (const path of [p.test,p.guide]) {
      assert.match(path,/^(?:apps|docs|deploy|packages|research|scripts)\/[\w./-]+$/u);
      assert.ok(!path.includes('..') && readFileSync(file(path)).length>0);
    }
    if (!p.experiment) {
      assert.equal(p.adapter_version,adapterVersion);
      assert.equal(p.adapter_sha256,adapterHash(p.harness),p.harness+' adapter changed, review the release pin');
    }
  }
}

export function verifiedSupport(report,source) {
  checkPins();
  const releases=report?.releases??[];
  if (report) {
    assert.ok(report.schema==='harniqo.runtime-support.v1' && report.source===source &&
      /^[a-f0-9]{40}$/u.test(source),'INVALID_SUPPORT_SOURCE');
  }
  const qualified=new Set();
  const combinations=[];
  for (const row of releases.filter(r=>r.eligible===true)) {
    const pin=pins.find(p=>!p.experiment && p.harness===row.harness && p.harness_version===row.harness_version
      && p.image_digest===row.image_digest && p.adapter_sha256===row.adapter_sha256 && p.adapter_version===row.adapter_version
      && p.models.includes(row.model));
    assert.ok(pin,'UNPINNED_SUPPORT');
    assert.ok(row.evidence==='checked' && row.stage==='stable' && digest(row.configuration_sha256)
      && row.report_sha256.length && row.report_sha256.every(digest)
      && !row.missing_core.length && !row.unverified_claims.length && !row.missing_faults.length
      && (row.integration_mode==='managed_native' && ['workspace_vm','dedicated'].includes(row.profile)
        || row.integration_mode==='external_native' && row.profile==='external')
      && ['workspace_vm','process_tree','logical_turn'].includes(row.stop_guarantee),'INVALID_SUPPORT_SCOPE');
    const verified=capabilities.filter(name=>row.capabilities[name]?.verified===true);
    assert.ok(core.every(name=>verified.includes(name)),'MISSING_SUPPORT_CASES');
    qualified.add(pin.harness);
    combinations.push({pin,row,verified});
  }
  if (report) {
    assert.ok(qualified.size>=3 && report.minimum_distinct_met===true,'MINIMUM_DISTINCT_NOT_MET');
    assert.ok(JSON.stringify([...qualified].sort())===JSON.stringify(report.qualified),'INCONSISTENT_QUALIFICATION');
  }
  return {qualified,combinations};
}

// Only emit reviewed pin data, enumerated labels and digests. Never copy the
// report body, private paths, deployment IDs or credentials to release notes.
export function releaseNotes(report,source) {
  const {qualified,combinations}=verifiedSupport(report,source);
  const details=[];
  for (const {pin,row,verified} of combinations) {
    details.push([
      '### '+pin.harness+' · '+row.model+' · '+row.profile,
      '集成方式 `'+row.integration_mode+'`，停止保证 `'+row.stop_guarantee+'`。',
      '已验证能力 '+verified.map(v=>'`'+v+'`').join('、')+'。',
      '配置 SHA-256 `'+row.configuration_sha256+'`。',
      '原生报告 SHA-256 '+row.report_sha256.map(d=>'`'+d+'`').join('、')+'。',
    ].join('\n\n'));
  }
  const lines=[
    '# Harniqo '+version+' 版本说明与支持矩阵','',
    report?'源码提交 `'+source+'`。仅下列正式组合通过版本准入，整版发布仍需完成其余验收。':
      '工程预览。当前尚未发布正式支持组合。客户端可按授权选择云端部署、发送指令、管理任务与比较结果。','',
    'Linux amd64 执行环境。模型列为计划核对的目标，正式支持精确到下方列出的模型、配置、能力和部署方式。其他组合均未获正式支持。','',
    '| Harness | 版本 | Adapter | 目标模型 | 级别 | 依据 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  const link=path=>report?'https://github.com/StateKnot/Harniqo/blob/'+source+'/'+path:path;
  for (const p of pins) {
    const label=p.experiment?'独立实验':qualified.has(p.harness)?'有正式组合':'预览';
    lines.push('| '+p.harness+' | `'+p.harness_version+'` | '+(p.adapter_version??'无，'+p.experiment)
      +' | '+p.models.join('、')+' | '+label+' | [检查]('+link(p.test)+') · [范围]('+link(p.guide)+') |');
  }
  if (details.length) lines.push('','## 正式组合','',...details.sort().flatMap(d=>[d,'']));
  lines.push('','## 镜像与限制','');
  for (const p of pins) {
    lines.push('- **'+p.harness+'** '+p.limitations+' 镜像 `'+p.image_digest+'`。'
      +(p.adapter_sha256?' Adapter 源码 SHA-256 `'+p.adapter_sha256+'`。':''));
  }
  lines.push('','## 版本窗口','',
    '桌面与 Runner 使用契约 `'+contractVersion+'`，遵守平台返回的最低补丁版本。当前握手只接受 0.1 系列稳定补丁。握手成功不会扩大 Harness 支持范围。','',
    '升级前查看[兼容性与维护步骤]('+link('scripts/release/README.md')+'#版本支持)，核对[测试用例]('+link('scripts/qualification/runtime-runs.md')+')。','');
  return lines.join('\n');
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const [mode,path,expected,...extra]=process.argv.slice(2);
  const notes=file('RELEASE_NOTES.md');
  if (mode==='--release' && path && digest(expected) && !extra.length) {
    const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
    assert.equal(git('status','--porcelain'),'','Clean release checkout required');
    const raw=readFileSync(path);
    assert.ok(hash(raw)===expected,'SUPPORT_DIGEST_MISMATCH');
    process.stdout.write(releaseNotes(JSON.parse(raw),git('rev-parse','HEAD')));
  } else if (mode==='--write' && !path) writeFileSync(notes,releaseNotes());
  else if (mode==='--check' && !path) {
    assert.ok(readFileSync(notes,'utf8')===releaseNotes(),'Stale RELEASE_NOTES.md, run node scripts/release/support.mjs --write');
    console.log('Checked release pins, adapter digests, evidence links and preview notes');
  } else throw Error('Expected --check, --write, or --release REPORT SHA256');
}

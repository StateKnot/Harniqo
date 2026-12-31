import {isPluginHarness,type HarnessId} from '../../../packages/client/harness-id.ts';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { Client } from 'pg';
import contract from '../../../packages/contracts/schemas/contract.schema.json' with {type:'json'};

export async function registerFixture(ownerUrl:URL, option:{memory_policy?:string;harness_release_id:string;adapter_release_id:string;image_digest:string},
  profile:'dedicated'|'workspace_vm'|'external', legacy?:string[], harness:HarnessId='hermes',stage=false) {
  const {manageRuntime,verifyRelease}=await import(new URL('../../../deploy/workbench/runtime-catalog.mjs',import.meta.url).href);
  const url='https://example.invalid/fixture';
  const subject={id:randomUUID(),harness,harness_release_id:option.harness_release_id,harness_version:harness==='openclaw'?'2026.10.8':harness==='opencode'?'1.19.5':harness==='octop'?'1.0.3b1':'fixture',
    adapter_release_id:option.adapter_release_id,adapter_version:'fixture',image_digest:option.image_digest,
    harness_source:url,adapter_source:url,image_source:url,license:'MIT',integration_mode:profile==='external'?'external_native':'managed_native',profile,
    stop_guarantee:isPluginHarness(harness)?'none':harness==='octop'?'request_acknowledged':profile==='workspace_vm'?'workspace_vm':'logical_turn',configuration_schema:'ConfigurationOption'};
  const id=randomUUID(), suite='fixture',tested_at='2026-12-01T00:00:00Z';
  const passed=['new_session','files','reliable_stop','native_resume','clarification','branching'];
  if (harness==='openclaw') passed.splice(3,3,'native_resume','usage','tool_approval');
  if (harness==='opencode') passed.splice(3,3,'native_resume','usage','tool_approval');
  if (harness==='octop') passed.splice(1,5,'native_resume','files','tool_approval','usage');
  if (!legacy) passed.push('tool_approval');
  if (option.memory_policy==='workspace') passed.push('workspace_memory');
  if (profile==='workspace_vm' && harness==='hermes') passed.push('mcp_tools');
  if (isPluginHarness(harness)) passed.splice(1);
  const report=JSON.stringify({subject,suite,passed,tested_at,result:'passed'});
  const evidence=[{id,suite,tested_at,passed,report_sha256:createHash('sha256').update(report).digest('hex')}];
  const features=Object.fromEntries([...contract.$defs.RuntimeFeatures.required,
    ...(option.memory_policy==='workspace'?['workspace_memory']:[]),...(passed.includes('mcp_tools')?['mcp_tools']:[])].map(name=>[name,{
    status:passed.includes(name)?'supported':name==='usage'?'unsupported':'unknown',
    limitations:[],evidence_ids:passed.includes(name)?[id]:[]}]));
  const doc={...subject,stage:'preview',features,evidence};
  await assert.rejects(verifyRelease({...doc,adapter_version:'other'},async()=>report),/EVIDENCE_MISMATCH/u);
  await assert.rejects(verifyRelease({...doc,features:{...features,event_history:features.new_session}},async()=>report),isPluginHarness(harness)?/INVALID_PLUGIN_GUARANTEES/u:/FEATURE_UNPROVEN/u);
  await assert.rejects(verifyRelease(doc,async()=>report+' '),/EVIDENCE_MISMATCH/u);
  const client=new Client({connectionString:ownerUrl.href});
  await client.connect();
  try {
    await client.query('BEGIN');
    const load=async(path:string)=>path.includes(id)?report:JSON.stringify(doc);
    await manageRuntime(client,['import','/fixture/release.json'],load);
    await manageRuntime(client,['import','/fixture/release.json'],load);
    const matrix=await manageRuntime(client,['matrix','/fixture'],load);
    const row=matrix.releases.find((r:{id:string})=>r.id===doc.id);
    const stored=await client.query('SELECT manifest FROM harniqo.runtime_releases WHERE id=$1',[doc.id]);
    assert.deepEqual(await verifyRelease(stored.rows[0].manifest,load),doc);
    assert.equal(row.evidence,'unavailable_or_invalid','a valid fixture has no native cases');
    assert.equal(row.capabilities.new_session.verified,false);
    assert.equal(row.eligible,false,'protocol fixtures never qualify a real release');
    assert.ok(row.missing_faults.includes('fault_isolated'));
    assert.deepEqual(matrix.qualified,[]);
    if (legacy) {
      const command=[profile==='external'?(stage?'stage-external':'connect-external'):'link-legacy',...legacy,doc.id];
      await manageRuntime(client,command,load);
      if(profile==='external') await manageRuntime(client,command,load);
    }
    await client.query('COMMIT');
    return doc;
  } finally { await client.end(); }
}

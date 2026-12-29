import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {privateBytes} from '../../deploy/workbench/managed-host.mjs';
import {executionRequirements} from '../../packages/client/execution-requirements.ts';
import {verifiedSupport} from '../release/support.mjs';

export async function reviewedSupport(directory,expected) {
  const source=execFileSync('git',['rev-parse','HEAD'],{cwd:new URL('../../',import.meta.url),encoding:'utf8'}).trim();
  const bytes=await privateBytes(join(directory,'support.json'),16*1024*1024);
  assert.ok(createHash('sha256').update(bytes).digest('hex')===expected);
  const {combinations}=verifiedSupport(JSON.parse(bytes),source);
  return {source,combinations};
}

const identity=['harness','harness_release_id','adapter_release_id','harness_version','adapter_version',
  'image_digest','integration_mode','profile','stage','stop_guarantee','model'];

// Only fixed labels may reach the CLI. Never print a private plan or assertion.
export class ExecutionMismatch extends Error {}

export function supportedCandidate(c,combinations) {
  const matches=combinations.filter(({row})=>row.id===c.release_id &&
    row.platform_configuration_sha256===c.configuration_sha256 && identity.every(k=>row[k]===c[k]));
  assert.ok(matches.length===1);
  const {verified,row:{execution}}=matches[0];
  if(!execution || ![execution.endpoint_sha256,execution.parameters_sha256,execution.effective_parameters_sha256]
    .every(v=>typeof v==='string' && /^[a-f0-9]{64}$/u.test(v)))
    throw new ExecutionMismatch('missing model execution evidence');
  if(createHash('sha256').update(c.endpoint_ref).digest('hex')!==execution.endpoint_sha256)
    throw new ExecutionMismatch('endpoint mismatch');
  if(c.parameters_sha256!==execution.parameters_sha256)
    throw new ExecutionMismatch('parameter pin mismatch');
  if(c.memory_policy==='workspace') assert.ok(verified.includes('workspace_memory'));
  if(c.mcp?.length) assert.ok(verified.includes('mcp_tools'));
  return (hasInputs,requiresApproval,verifier)=>{
    const check=executionRequirements(c,hasInputs,requiresApproval,verifier);
    assert.ok(!check.issues.size);
    for(const capability of check.requirements)
      assert.ok(verified.includes(capability==='strong_stop'?'reliable_stop':capability));
  };
}

import { contractValidator } from '../../packages/contracts/validation.ts';
import { loadVmKeys, verifyBrokerStop } from '../../apps/control-plane/runner-registration/vm-authority.ts';

const uuid = contractValidator('Identifier');
const digest = contractValidator('Sha256');
const leaseBinding = contractValidator('LeaseBinding');
const vmStop = contractValidator('WorkspaceVmStoppedProof');
const fields = (record,names) => record && typeof record === 'object' && !Array.isArray(record)
  && Object.keys(record).length === names.length && names.every(name => Object.hasOwn(record,name));

export async function manageVmRoute(client, action, spec, keysPath) {
  if (action === 'runner-vm-grading') return registerGradingSlot(client,spec,await loadVmKeys(keysPath));
  if (action === 'runner-vm-preparer') {
    const { rows } = await client.query('SELECT harniqo.register_vm_preparer($1::jsonb) AS id',[JSON.stringify(spec)]);
    return { runnerId: rows[0].id, slots: spec.slots };
  }
  if (action === 'runner-vm-recover') {
    if (!fields(spec,['assignment_id','binding','proof']) || !uuid(spec.assignment_id) || !leaseBinding(spec.binding) || !vmStop(spec.proof)
      || !keysPath) throw new Error('SCOPED_BROKER_STOP_PROOF_REQUIRED');
    const issuer = verifyBrokerStop(spec.proof,await loadVmKeys(keysPath));
    const { rows } = await client.query('SELECT harniqo.record_vm_stop($1,$2,$3,$4,true) AS receipt',
      [spec.assignment_id,JSON.stringify(spec.binding),issuer,JSON.stringify(spec.proof)]);
    return rows[0].receipt;
  }
  const ids = ['organization_id','project_id','session_id','pool_id','platform_epoch','runner_id','resource_id'];
  const raw = spec?.model_limits === undefined ? {max_requests:32,max_request_tokens:4096,max_output_tokens:65536} : spec.model_limits;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('INVALID_MODEL_LIMITS');
  const limits = {max_input_tokens:4194304,max_tool_steps:32,...raw};
  const names = ['max_requests','max_request_tokens','max_output_tokens','max_input_tokens','max_tool_steps'];
  if (!fields(limits,names) || !names.every(name=>Number.isSafeInteger(limits[name]) && limits[name]>0)
    || limits.max_input_tokens>1000000000 || limits.max_tool_steps>10000
    || limits.max_requests>10000 || limits.max_request_tokens>1048576 || limits.max_output_tokens>1000000000
    || limits.max_request_tokens>limits.max_output_tokens) throw new Error('INVALID_MODEL_LIMITS');
  if (!fields(spec,[...ids,...(spec?.model_limits ? ['model_limits'] : []),'template_id','configuration_sha256','image_digest','issuer_id','recovery_generation'])
    || !ids.every(name=>uuid(spec[name])) || typeof spec.template_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(spec.template_id)
    || !digest(spec.configuration_sha256) || !digest(spec.issuer_id) || typeof spec.image_digest !== 'string'
    || !/^sha256:[0-9a-f]{64}$/u.test(spec.image_digest) || !Number.isSafeInteger(spec.recovery_generation) || spec.recovery_generation<1) {
    throw new Error('INVALID_VM_ROUTE_SPEC');
  }
  const { rows } = await client.query('SELECT harniqo.configure_vm_runner_route($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS id',
    [...ids.map(name=>spec[name]), spec.template_id,spec.configuration_sha256,spec.image_digest,spec.issuer_id,spec.recovery_generation]);
  const gateway = await client.query(`INSERT INTO harniqo.workspace_model_gateways AS g
      (resource_id,gateway_login,max_requests,max_request_tokens,max_output_tokens,max_input_tokens,max_tool_steps)
    VALUES($1,'harniqo_model_gateway',$2,$3,$4,$5,$6)
    ON CONFLICT(resource_id) DO UPDATE SET gateway_login=EXCLUDED.gateway_login
      WHERE (g.gateway_login,g.max_requests,g.max_request_tokens,g.max_output_tokens,g.max_input_tokens,g.max_tool_steps)=
        (EXCLUDED.gateway_login,EXCLUDED.max_requests,EXCLUDED.max_request_tokens,EXCLUDED.max_output_tokens,EXCLUDED.max_input_tokens,EXCLUDED.max_tool_steps)`,
    [spec.resource_id,...names.map(name=>limits[name])]);
  if (gateway.rowCount!==1) throw new Error('VM_GATEWAY_LIMIT_CONFLICT');
  return {routeId:rows[0].id,resourceId:spec.resource_id,modelLimits:limits};
}
export async function registerGradingSlot(client,spec,keys) {
  const ids=['organization_id','project_id','platform_epoch','runner_id','resource_id','workspace_id','revision_id'];
  if (!fields(spec,[...ids,'template_id','configuration_sha256','program_sha256','issuer_id','recovery_generation']) ||
      !ids.every(k=>uuid(spec[k])) || !digest(spec.program_sha256) || !digest(spec.configuration_sha256) ||
      !digest(spec.issuer_id) || !keys.has(spec.issuer_id) || typeof spec.template_id!=='string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(spec.template_id) ||
      !Number.isSafeInteger(spec.recovery_generation) || spec.recovery_generation<1) throw Error('INVALID_GRADING_SLOT');
  const result=await client.query(`INSERT INTO harniqo.verification_slots AS s
    (runner_id,resource_id,workspace_id,revision_id,template_id,configuration_sha256,issuer_id,recovery_generation)
    SELECT r.runner_id,$5,$6,v.id,$8,$9,$10,$11
      FROM harniqo.runner_registrations r CROSS JOIN harniqo.verifier_revisions v
      WHERE (r.organization_id,r.project_id,r.platform_epoch,r.runner_id)=($1,$2,$3,$4)
      AND r.revoked_at IS NULL AND (v.id,v.program_sha256)=($7,$12)
    ON CONFLICT(resource_id) DO UPDATE SET enabled=true WHERE s.enabled AND
      (s.runner_id,s.workspace_id,s.revision_id,s.template_id,s.configuration_sha256,s.issuer_id,s.recovery_generation)=
      (EXCLUDED.runner_id,EXCLUDED.workspace_id,EXCLUDED.revision_id,EXCLUDED.template_id,EXCLUDED.configuration_sha256,
       EXCLUDED.issuer_id,EXCLUDED.recovery_generation)`,
    [...ids.map(name=>spec[name]),spec.template_id,spec.configuration_sha256,spec.issuer_id,spec.recovery_generation,spec.program_sha256]);
  if(result.rowCount!==1) throw Error('GRADING_BINDING_CONFLICT');
  return {resourceId:spec.resource_id,runnerId:spec.runner_id};
}

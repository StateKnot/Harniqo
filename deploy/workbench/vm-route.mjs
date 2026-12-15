import { contractValidator } from '../../packages/contracts/validation.ts';
import { loadVmKeys, verifyBrokerStop } from '../../apps/control-plane/runner-registration/vm-authority.ts';

const uuid = contractValidator('Identifier');
const digest = contractValidator('Sha256');
const leaseBinding = contractValidator('LeaseBinding');
const vmStop = contractValidator('WorkspaceVmStoppedProof');
const fields = (record,names) => record && typeof record === 'object' && !Array.isArray(record)
  && Object.keys(record).length === names.length && names.every(name => Object.hasOwn(record,name));

export async function manageVmRoute(client, action, spec, keysPath) {
  if (action === 'runner-vm-recover') {
    if (!fields(spec,['assignment_id','binding','proof']) || !uuid(spec.assignment_id) || !leaseBinding(spec.binding) || !vmStop(spec.proof)
      || !keysPath) throw new Error('SCOPED_BROKER_STOP_PROOF_REQUIRED');
    const issuer = verifyBrokerStop(spec.proof,await loadVmKeys(keysPath));
    const { rows } = await client.query('SELECT harniqo.record_vm_stop($1,$2,$3,$4,true) AS receipt',
      [spec.assignment_id,JSON.stringify(spec.binding),issuer,JSON.stringify(spec.proof)]);
    return rows[0].receipt;
  }
  const ids = ['organization_id','project_id','session_id','pool_id','platform_epoch','runner_id','resource_id'];
  if (!fields(spec,[...ids,'template_id','configuration_sha256','image_digest','issuer_id','recovery_generation'])
    || !ids.every(name=>uuid(spec[name])) || typeof spec.template_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(spec.template_id)
    || !digest(spec.configuration_sha256) || !digest(spec.issuer_id) || typeof spec.image_digest !== 'string'
    || !/^sha256:[0-9a-f]{64}$/u.test(spec.image_digest) || !Number.isSafeInteger(spec.recovery_generation) || spec.recovery_generation<1) {
    throw new Error('INVALID_VM_ROUTE_SPEC');
  }
  const { rows } = await client.query('SELECT harniqo.configure_vm_runner_route($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS id',
    [...ids.map(name=>spec[name]), spec.template_id,spec.configuration_sha256,spec.image_digest,spec.issuer_id,spec.recovery_generation]);
  await client.query(`INSERT INTO harniqo.workspace_model_gateways(resource_id,gateway_login)
    VALUES($1,'harniqo_model_gateway') ON CONFLICT(resource_id) DO NOTHING`,[spec.resource_id]);
  return {routeId:rows[0].id,resourceId:spec.resource_id};
}

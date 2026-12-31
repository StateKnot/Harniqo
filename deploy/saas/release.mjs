import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {applySchema,platformIntake,schemaPlan} from '../../apps/control-plane/release-schema.ts';
import {runnerPolicyId} from '../../apps/control-plane/runner-registration/api.ts';

function requireCheck(test,code) {
  if(!test) throw Error(code);
}

async function checkProcesses(client,spec) {
  // Keep dispatch and release leases stable until the admission update commits.
  await client.query('LOCK TABLE harniqo_deploy.saas_replicas,harniqo.dispatch_workers IN SHARE MODE');
  const {rows}=await client.query(`SELECT r.component,r.node_name,r.release_sha256,r.instance_id,
      d.process_id FROM (SELECT * FROM harniqo_deploy.saas_replicas WHERE expires_at>statement_timestamp()) r
      FULL JOIN (SELECT * FROM harniqo.dispatch_workers WHERE expires_at>statement_timestamp()) d
        ON d.process_id=r.instance_id`);
  requireCheck(rows.every(r=>r.release_sha256===spec.control &&
      (r.component==='dispatch')===Boolean(r.process_id)) &&
    isDeepStrictEqual(rows.map(r=>r.component+'/'+r.node_name).sort(),spec.replicas),'FLEET_REPLICAS_PENDING');
}

function matchingPins(actual,expected,legacy) {
  const {interactive_reserve:i=0,trial_reserve:t=0,...pins}=expected;
  // Only drain/seal can run before migration 129. Tickets and admission
  // require the deployed reservations to match, including an all-flex plan.
  return (legacy || (i===(actual.interactive_reserve??0) && t===(actual.trial_reserve??0))) &&
    Object.entries(pins).every(([key,value])=>actual[key]===value);
}

async function checkRunners(client,spec,live,legacy=false) {
  await client.query(`LOCK TABLE harniqo.vm_preparation_hosts,harniqo.runner_registrations,
    harniqo.verification_slots IN SHARE MODE`);
  const {rows}=await client.query(`SELECT r.runner_id,r.execution_target_id,r.project_id,r.max_capacity,
      (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)=
        (r.organization_id,r.project_id,r.execution_target_id,r.platform_epoch) AS valid,
      EXISTS(SELECT FROM harniqo.verification_slots s WHERE s.runner_id=r.runner_id) AS grader,
      r.build_id=$3 AND r.policy_hash=$4 AND r.heartbeat_until>clock_timestamp()
        AND r.certificate_expires_at>clock_timestamp() AND r.fingerprint IS NOT NULL AS ready,
      r.capacity,h.slots,h.pins,
      (SELECT count(*)::int FROM harniqo.deployment_preparations p
         WHERE p.vm_runner_id=r.runner_id AND p.state='ready') AS prepared,
      (SELECT count(*)::int FROM harniqo.verification_slots s
         WHERE s.runner_id=r.runner_id AND s.enabled
           AND NOT EXISTS(SELECT FROM harniqo.verification_leases l WHERE l.resource_id=s.resource_id)) AS grading
    FROM harniqo.runner_registrations r LEFT JOIN harniqo.vm_preparation_hosts h USING(runner_id)
    WHERE r.organization_id=$1 AND r.platform_epoch=$2 AND r.revoked_at IS NULL`,
    [spec.organization,spec.platform.platform_epoch,spec.platform.build_id,runnerPolicyId(spec.platform)]);
  const matched=rows.filter(r=>r.slots!==null||r.grader||Object.hasOwn(spec.runners,r.runner_id));
  requireCheck(matched.length===Object.keys(spec.runners).length,'FLEET_RUNNERS_CHANGED');
  for(const r of matched) {
    const host=spec.runners[r.runner_id];
    requireCheck(host && host.slots<=r.max_capacity && (host.kind==='grading'
      ? r.slots===null && r.grader && (!live || r.grading>=host.slots)
      : r.valid && !r.grader && r.project_id===host.project && r.slots===host.slots && r.execution_target_id===host.target &&
        matchingPins(r.pins,host.pins,legacy)), 'FLEET_RUNNERS_CHANGED');
    if(live) requireCheck(r.ready && r.capacity>=(host.kind==='grading'?host.slots:r.prepared),
      'FLEET_RUNNERS_PENDING');
  }
  return matched.filter(r=>r.slots!==null).map(r=>({
    runnerId:r.runner_id,organizationId:spec.organization,projectId:r.project_id,
    executionTargetId:r.execution_target_id,platformEpoch:spec.platform.platform_epoch,pins:r.pins
  }));
}

async function tickets(client,spec) {
  const hosts=await checkRunners(client,spec,false);
  const sql=await readFile(new URL('../private/workspace-bindings.sql',import.meta.url),'utf8');
  const {rows}=await client.query(sql.replace('{exclude}',''));
  const bindings={};
  for(const item of rows[0].bindings) {
    const host=hosts.find(h=>h.runnerId===item.runner_id);
    requireCheck(host && host.organizationId===item.organization_id && host.projectId===item.project_id &&
        host.platformEpoch===item.platform_epoch && host.executionTargetId===item.execution_target_id &&
        !Object.hasOwn(bindings,item.workspace_id),'FLEET_UNKNOWN_WORKSPACE');
    bindings[item.workspace_id]=item;
  }
  return {hosts,bindings};
}

// The admin connection is scoped to one organization. Verify its binding
// before any write, including draining or migrating an older release.
export async function rollout(client,spec,action,revision) {
  const {organization,platform,source,target}=spec;
  await client.query("SET LOCAL lock_timeout='5s'");
  const site=await client.query(`SELECT 1 FROM harniqo.saas_site s JOIN harniqo.organization_admission a
    USING(organization_id) WHERE s.organization_id=$1 AND s.platform_id=$2 AND s.platform_epoch=$3
    AND a.state='active' FOR SHARE`,[organization,platform.platform_id,platform.platform_epoch]);
  requireCheck(site.rowCount===1,'FLEET_SITE_MISMATCH');
  const schema=await schemaPlan(client);
  requireCheck(schema.fingerprint===target,'FLEET_WRONG_RELEASE');
  if(action==='status') {
    const gate=await platformIntake(client,'status');
    const history=await client.query('SELECT previous FROM harniqo_deploy.intake_history WHERE revision=$1',[gate.revision]);
    return {gate,schema:schema.currentFingerprint,previous:history.rows[0]?.previous};
  }
  await client.query('SELECT revision FROM harniqo_deploy.intake WHERE singleton FOR UPDATE');
  const gate=await platformIntake(client,'status');
  requireCheck(gate.revision===revision,'INTAKE_REVISION_CONFLICT');
  if(action==='drain'||action==='seal'||action==='migrate') {
    requireCheck(schema.currentFingerprint===source,'FLEET_SOURCE_CHANGED');
    if(action==='drain'||action==='seal') {
      // A source with migration 106 predates the process registry.
      if(action==='drain' && schema.applied>=108) await checkProcesses(client,{...spec,control:spec.prior});
      await checkRunners(client,spec,false,schema.pending.includes('129-workspace-reservations.sql'));
      return platformIntake(client,action,revision);
    }
    requireCheck(gate.mode==='sealed'&&gate.idle,'PLATFORM_NOT_DRAINED');
    await applySchema(client,()=>{},{source,target,revision});
    return {revision,mode:gate.mode,schema:target};
  }
  requireCheck(['ready','resume','live','tickets'].includes(action),'INVALID_FLEET_OPERATION');
  requireCheck(!schema.pending.length && schema.currentFingerprint===target,'FLEET_SCHEMA_MISMATCH');
  requireCheck(action==='live'?gate.mode==='accepting':gate.mode==='sealed'&&gate.idle,'FLEET_INTAKE_CHANGED');
  if(action==='tickets') return tickets(client,spec);
  await checkProcesses(client,spec);
  await checkRunners(client,spec,true);
  if(action==='resume') return platformIntake(client,'resume',revision);
  return {revision,mode:gate.mode};
}

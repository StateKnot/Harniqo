import {isPluginHarness} from '../../packages/client/harness-id.ts';
import { validateSeed } from './seed.mjs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { contractValidator } from '../../packages/contracts/validation.ts';

const valid = contractValidator('RuntimeRelease');
const identifier = contractValidator('Identifier');
const requirements = new Set(['new_session','native_resume','tool_approval','clarification','files','strong_stop','usage','workspace_memory','mcp_tools']);
export const core = ['new_session','event_history','reliable_stop','artifacts','identity_attribution','model_configuration'];
export async function verifyRelease(doc, readReport) {
  if (!valid(doc) || Buffer.byteLength(JSON.stringify(doc))>49152) throw Error('INVALID_RUNTIME_RELEASE');
  const {features,evidence,stage,...subject}=doc;
  if (isPluginHarness(doc.harness) && (doc.integration_mode!=='external_native' || doc.profile!=='external'
    || stage!=='preview' || doc.stop_guarantee!=='none'
    || Object.entries(features).some(([name,f])=>f.status==='supported' && name!=='new_session')))
    throw Error('INVALID_PLUGIN_GUARANTEES');
  const managed=doc.integration_mode==='managed_native';
  if (features.mcp_tools?.status==='supported' && (doc.harness!=='hermes' || doc.profile!=='workspace_vm'))
    throw Error('INVALID_RELEASE_GUARANTEES');
  if (managed===(doc.profile==='external') || (doc.stop_guarantee==='workspace_vm' && doc.profile!=='workspace_vm')
    || (doc.stop_guarantee==='process_tree' && doc.profile!=='dedicated')
    || (features.reliable_stop.status==='supported') !== !['none','request_acknowledged'].includes(doc.stop_guarantee)
    || (stage==='stable' && core.some(name=>features[name].status!=='supported'))) throw Error('INVALID_RELEASE_GUARANTEES');
  const proofs=new Map();
  for (const item of evidence) {
    const text=await readReport(item.id);
    const report=JSON.parse(text);
    if (proofs.has(item.id) || createHash('sha256').update(text).digest('hex')!==item.report_sha256
      || !isDeepStrictEqual(report.subject,subject) || report.suite!==item.suite || report.tested_at!==item.tested_at
      || Date.parse(item.tested_at)>Date.now() || !isDeepStrictEqual(report.passed,item.passed)
      || report.result!=='passed') throw Error('RUNTIME_EVIDENCE_MISMATCH');
    proofs.set(item.id,item.passed);
  }
  for (const [name,f] of Object.entries(features)) {
    if (f.limitations.some(text=>/[\p{Cc}\p{Cf}\p{Cs}]/u.test(text))
      || (f.status!=='supported' && f.evidence_ids.length)
      || f.evidence_ids.some(id=>!proofs.get(id)?.includes(name))) throw Error('RUNTIME_FEATURE_UNPROVEN');
  }
  return doc;
}

// Run only within the bootstrap migrator transaction. Never accept an
// assertion of compatibility from the project management API.
async function rolloutCompatibility(client,action,values,privateText) {
  const scope=values.slice(0,4), [, , ,job,path,digest]=values;
  const inspect=action!=='verify-compatible';
  if (values.length!==(inspect?4:6) || !scope.every(v=>identifier(v))) throw Error('INVALID_ROLLOUT_SCOPE');
  const text=inspect?null:await privateText(path,1048576);
  const {rows:[row]}=await client.query(`SELECT harniqo.rollout_data_subject(j.id) AS subject,
      date_trunc('milliseconds',j.changed_at) AS since
    FROM harniqo.deployment_admissions a JOIN harniqo.deployment_rollouts j USING(organization_id,project_id,deployment_id)
    WHERE (a.organization_id,a.project_id,a.deployment_id,j.id)=($1,$2,$3,$4)
      AND a.mode='draining' AND j.state='awaiting_data' FOR UPDATE OF a,j`,scope);
  if (!row?.subject) throw Error('ROLLOUT_NOT_CHECKABLE');
  const {subject}=row;
  if (action==='plan-backup') {
    // Include branches and disabled sessions, but never a superseded revision's data.
    const {rows:[{sessions}]}=await client.query('SELECT harniqo.rollout_sessions($1) AS sessions',[subject.source_id]);
    if (sessions.some(s=>!s.runtime_instance_id)) throw Error('UNRESOLVED_WORKSPACE');
    return {plan:{subject,sessions}};
  }
  if (inspect) return {subject};
  if (createHash('sha256').update(text).digest('hex')!==digest) throw Error('ROLLOUT_DIGEST_MISMATCH');
  const report=JSON.parse(text);
  const tested=Date.parse(report?.tested_at);
  if (!isDeepStrictEqual(report?.subject,subject) || report.suite!=='harniqo.runtime-data-compatibility.v1'
    || report.result!=='passed' || !Number.isFinite(tested) || new Date(tested).toISOString()!==report.tested_at
    || tested<row.since.getTime() || tested>Date.now()
    || typeof report.source_format_sha256!=='string' || !/^[0-9a-f]{64}$/u.test(report.source_format_sha256)
    || report.target_format_sha256!==report.source_format_sha256
    || !isDeepStrictEqual(report.passed,['source_to_target','target_to_source','workspace_ownership','session_history','artifact_read']))
    throw Error('ROLLOUT_EVIDENCE_MISMATCH');
  await client.query(`INSERT INTO harniqo.rollout_data_checks
    (job_id,source_id,target_sha256,platform_epoch,procedure,report_sha256,subject)
    VALUES ($1,$2,$3,$4,'compatible',$5,$6) ON CONFLICT (job_id) DO NOTHING`,
    [job,subject.source_id,subject.target_sha256,subject.platform_epoch,digest,subject]);
  const saved=await client.query(`SELECT job_id,procedure,report_sha256,checked_at FROM harniqo.rollout_data_checks
    WHERE job_id=$1 AND report_sha256=$2 AND subject=$3 AND procedure='compatible'`,[job,digest,subject]);
  if (!saved.rowCount) throw Error('ROLLOUT_CHECK_CONFLICT');
  return saved.rows[0];
}

export async function manageRuntime(client,args,privateText) {
  const [action,...values]=args;
  if (['inspect-rollout','plan-backup','verify-compatible'].includes(action)) return rolloutCompatibility(client,action,values,privateText);
  if (action==='add-plugin-worker' && values.length===4) {
    const [release,profileFile,rootDir,slotDir]=values;
    if(!identifier(release)) throw Error('INVALID_TARGET');
    const profile=JSON.parse(await privateText(profileFile,16384));
    if(!contractValidator('ComparisonProfile')(profile)) throw Error('INVALID_COMPARISON_PROFILE');
    const {pluginWorker}=await import('./dedicated-provision.mjs');
    const {session,child,proof}=await pluginWorker(rootDir,slotDir);
    const {rows}=await client.query('SELECT harniqo.add_plugin_worker($1,$2,$3,$4,$5) AS session_id',
      [session,release,profile,child,proof]);
    return rows[0];
  }
  if (action==='add-comparison-worker' && values.length===4) {
    const [root,release,profileFile,seedFile]=values;
    if(!identifier(root)||!identifier(release)) throw Error('INVALID_TARGET');
    const profile=JSON.parse(await privateText(profileFile,16384));
    if(!contractValidator('ComparisonProfile')(profile)) throw Error('INVALID_COMPARISON_PROFILE');
    const seed=JSON.parse(await privateText(seedFile,32768));
    validateSeed(seed);
    if(!seed.profile.sessionId) throw Error('INVALID_TARGET');
    const {rows}=await client.query('SELECT harniqo.add_comparison_worker($1,$2,$3,$4) AS session_id',
      [root,release,profile,seed.profile]);
    return rows[0];
  }
  if (action==='pin-comparison' && values.length===6) {
    const [org,project,session,configuration,release,path]=values;
    if (![org,project,session,configuration,release].every(v=>identifier(v))) throw Error('INVALID_TARGET');
    const profile=JSON.parse(await privateText(path,16384));
    if(!contractValidator('ComparisonProfile')(profile)) throw Error('INVALID_COMPARISON_PROFILE');
    const params=[org,project,session,configuration,release,profile];
    await client.query(`INSERT INTO harniqo.comparison_profiles(session_id,configuration_revision_id,release_id,profile)
      SELECT t.session_id,t.configuration_revision_id,c.id,$6::jsonb FROM harniqo.run_targets t
      LEFT JOIN harniqo.legacy_runtime_links l USING(session_id,deployment_revision_id)
      LEFT JOIN harniqo.external_deployments x USING(session_id,deployment_revision_id)
      JOIN harniqo.runtime_releases c ON c.id=coalesce(x.release_id,l.release_id)
      WHERE (t.organization_id,t.project_id,t.session_id,t.configuration_revision_id,c.id)=($1,$2,$3,$4,$5)
        AND c.retired_at IS NULL AND t.enabled AND NOT t.is_branch
        AND NOT EXISTS(SELECT FROM harniqo.deployment_configuration_revisions r WHERE r.deployment_revision_id=t.deployment_revision_id)
      ON CONFLICT DO NOTHING`,params);
    const match=await client.query(`SELECT FROM harniqo.comparison_profiles p JOIN harniqo.run_targets t USING(session_id)
      WHERE (t.organization_id,t.project_id,p.session_id,p.configuration_revision_id,p.release_id,p.profile)=($1,$2,$3,$4,$5,$6::jsonb)`,params);
    if(!match.rowCount) throw Error('COMPARISON_PROFILE_CONFLICT');
    return {session_id:session,release_id:release};
  }
  if (action==='matrix' && (values.length===1 || values.length===2)) {
    let target;
    if (values.length===2) {
      const source=values[1];
      if (!/^[a-f0-9]{40}$/u.test(source)) throw Error('INVALID_SUPPORT_SOURCE');
      const {default:pins}=await import('./runtime-support.json',{with:{type:'json'}});
      target={source,pins:pins.filter(pin=>!pin.experiment)};
    }
    const {releaseMatrix}=await import('./runtime-matrix.mjs');
    const rows=await client.query(`SELECT manifest,
      harniqo.missing_features(manifest,$1::text[],true) AS blocked
      FROM harniqo.runtime_releases WHERE retired_at IS NULL ORDER BY manifest->>'harness',id`,[[...requirements]]);
    return releaseMatrix(rows.rows,id=>privateText(join(values[0],id+'.json'),1048576),target);
  }
  if (action==='import' && values.length===1) {
    const [path]=values;
    const doc=await verifyRelease(JSON.parse(await privateText(path,49152)),
      id=>privateText(join(dirname(path),id+'.json'),1048576));
    await client.query('LOCK TABLE harniqo.runtime_releases IN SHARE ROW EXCLUSIVE MODE');
    const inconsistent=await client.query(`SELECT 1 FROM harniqo.runtime_releases c, (SELECT $1::jsonb AS d) x
      WHERE (manifest->>'harness_release_id'=d->>'harness_release_id' AND
        (manifest->'harness',manifest->'harness_version',manifest->'harness_source',manifest->'license') IS DISTINCT FROM
        (d->'harness',d->'harness_version',d->'harness_source',d->'license'))
      OR (manifest->>'adapter_release_id'=d->>'adapter_release_id' AND
        (manifest->'adapter_version',manifest->'adapter_source') IS DISTINCT FROM (d->'adapter_version',d->'adapter_source'))
      OR (id=($1::jsonb->>'id')::uuid AND (manifest<>d OR retired_at IS NOT NULL)) LIMIT 1`,[doc]);
    if (inconsistent.rowCount) throw Error('IMMUTABLE_RELEASE');
    await client.query('INSERT INTO harniqo.runtime_releases(id,manifest) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING',[doc.id,doc]);
    return {releaseId:doc.id};
  }
  if (action==='retire' && values.length===1 && identifier(values[0])) {
    const updated=await client.query('UPDATE harniqo.runtime_releases SET retired_at=coalesce(retired_at,now()) WHERE id=$1',values);
    if (!updated.rowCount) throw Error('UNKNOWN_RELEASE');
    return {retired:values[0]};
  }
  if (action==='require' && values.length>=3 && values.slice(0,3).every(v=>identifier(v))) {
    const features=values.slice(3);
    if (new Set(features).size!==features.length || features.some(f=>!requirements.has(f))) throw Error('INVALID_REQUIRED_FEATURES');
    const updated=await client.query(`UPDATE harniqo.deployment_admissions SET required_features=$4
      WHERE organization_id=$1 AND project_id=$2 AND deployment_id=$3`,[...values.slice(0,3),features]);
    if (!updated.rowCount) throw Error('UNKNOWN_DEPLOYMENT');
    return {required:features};
  }
  // Register a dedicated provider-owned connector. This never creates,
  // modifies, or stops a remote service. Replays require the identical pin.
  if ((action==='connect-external' || action==='stage-external') && values.length===5 && values.every(v=>identifier(v))) {
    const stage=action==='stage-external';
    const target=await client.query(`SELECT deployment_id FROM harniqo.run_targets
      WHERE (organization_id,project_id,session_id,deployment_revision_id)=($1,$2,$3,$4)`,values.slice(0,4));
    if (!target.rowCount) throw Error('INVALID_EXTERNAL_BINDING');
    const args=[...values,target.rows[0].deployment_id];
    // Pin and close admission in the same statement. Never pause an already
    // confirmed connection when a provider retries after losing its receipt.
    await client.query(`WITH registered AS (INSERT INTO harniqo.external_deployments
      (organization_id,project_id,session_id,deployment_revision_id,release_id,deployment_id)
      SELECT $1,$2,$3,$4,$5,$6 WHERE NOT EXISTS(SELECT FROM harniqo.external_deployments WHERE session_id=$3)
      ON CONFLICT DO NOTHING RETURNING organization_id,project_id,deployment_id)
      UPDATE harniqo.deployment_admissions a SET mode='draining',connection_pending=true,revision=a.revision+1
      FROM registered x WHERE $7 AND (a.organization_id,a.project_id,a.deployment_id)=(x.organization_id,x.project_id,x.deployment_id)`,
      [...args,stage]);
    const receipt=await client.query(`SELECT deployment_id,session_id,release_id,connection_pending
      FROM harniqo.external_deployments JOIN harniqo.deployment_admissions USING(organization_id,project_id,deployment_id)
      WHERE (organization_id,project_id,session_id,deployment_revision_id,release_id,deployment_id)=($1,$2,$3,$4,$5,$6)`,args);
    if (!receipt.rowCount || (!stage && receipt.rows[0].connection_pending)) throw Error('INVALID_EXTERNAL_BINDING');
    const {connection_pending,...registered}=receipt.rows[0];
    return stage?{...registered,connection_pending}:registered;
  }
  // Old personal targets have no immutable configuration snapshot. The operator
  // attests the exact active session, revision and release installed on that host.
  if (action==='link-legacy' && values.length===5 && values.every(v=>identifier(v))) {
    const linked=await client.query(`INSERT INTO harniqo.legacy_runtime_links
      SELECT t.session_id,t.deployment_revision_id,c.id FROM harniqo.run_targets t
      JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id)
      JOIN harniqo.runtime_releases c ON c.manifest->>'harness_release_id'=b.harness_release_id::text
      WHERE (t.organization_id,t.project_id,t.session_id,t.deployment_revision_id,c.id)=($1,$2,$3,$4,$5)
        AND c.retired_at IS NULL AND c.manifest->>'harness'=t.harness AND c.manifest->>'integration_mode'='managed_native'
        AND (t.harness='hermes' OR c.manifest->>'profile'='dedicated')
        AND NOT EXISTS(SELECT FROM harniqo.deployment_configuration_revisions r WHERE r.deployment_revision_id=t.deployment_revision_id)
      ON CONFLICT(session_id) DO UPDATE SET release_id=excluded.release_id
        WHERE legacy_runtime_links.deployment_revision_id=excluded.deployment_revision_id AND
        (legacy_runtime_links.release_id=excluded.release_id OR EXISTS(SELECT FROM harniqo.runtime_releases old
          WHERE old.id=legacy_runtime_links.release_id AND old.retired_at IS NOT NULL))`,values);
    if (!linked.rowCount) throw Error('INVALID_LEGACY_BINDING');
    return {linked:values[2]};
  }
  throw Error('INVALID_RUNTIME_ACTION');
}

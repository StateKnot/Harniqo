import { validMcpPins } from '../../apps/runner/hermes-connector/configuration.ts';
import { createHash } from 'node:crypto';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const idFields = ['option_id', 'execution_target_id', 'harness_release_id', 'adapter_release_id', 'endpoint_ref', 'secret_ref', 'budget_policy_id'];
const limitFields = ['vcpus', 'memory_mib', 'disk_mib', 'wall_time_seconds', 'max_output_bytes'];

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function validSkill(ref) {
  return hasFields(ref,['name','version','sha256'])
    && typeof ref.name==='string' && /^[a-z][a-z0-9-]{0,62}$/u.test(ref.name)
    && typeof ref.version==='string' && /^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/u.test(ref.version)
    && typeof ref.sha256==='string' && /^[a-f0-9]{64}$/u.test(ref.sha256);
}

// Only reviewed instruction documents are supported. No YAML expansion, scripts or external files.
export async function installSkill(client,args,privateText) {
  const [org,project,name,version,sha256,path]=args;
  const ref={name,version,sha256};
  if (args.length!==6 || !uuid.test(org) || !uuid.test(project) || !validSkill(ref)) throw Error('INVALID_SKILL_IDENTITY');
  const content=await privateText(path,8192);
  if (createHash('sha256').update(content).digest('hex')!==sha256) throw Error('SKILL_HASH_MISMATCH');
  const header=/^---\r?\nname: ([a-z][a-z0-9-]{0,62})\r?\ndescription: ([^\r\n]{1,512})\r?\n---\r?\n([\s\S]+)$/u.exec(content);
  if (header?.[1]!==name || !header[2].trim() || !header[3].trim() || Buffer.byteLength(content)>8192
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]/u.test(content)) throw Error('INVALID_SKILL_DOCUMENT');
  const values=[org,project,name,version,sha256,content];
  await client.query(`INSERT INTO harniqo.project_skills(organization_id,project_id,name,version,sha256,content)
    SELECT $1::uuid,$2::uuid,$3,$4,$5,$6 WHERE EXISTS(SELECT FROM harniqo.workbench_project_budgets
      WHERE organization_id=$1 AND project_id=$2) ON CONFLICT DO NOTHING`,values);
  const found=await client.query(`SELECT 1 FROM harniqo.project_skills
    WHERE (organization_id,project_id,name,version,sha256)=($1,$2,$3,$4,$5)`,values.slice(0,5));
  if (!found.rowCount) throw Error('SKILL_VERSION_CONFLICT_OR_PROJECT_UNAVAILABLE');
  return ref;
}

export function validateConfigurationOption(option) {
  const policy=option?.tool_policy;
  if (policy !== undefined && (!hasFields(policy,['read_inputs','write_output','clarify'])
    || typeof policy.read_inputs!=='boolean' || typeof policy.clarify!=='boolean'
    || !['disabled','approval'].includes(policy.write_output))) throw Error('INVALID_TOOL_POLICY');
  const mcp=option?.mcp;
  if (mcp!==undefined && (!policy || !validMcpPins(mcp))) throw Error('INVALID_MCP_PINS');
  const memory=option?.memory_policy;
  if (memory!==undefined && (!policy || !['disabled','workspace'].includes(memory))) throw Error('INVALID_MEMORY_POLICY');
  const skills=option?.skills;
  if (skills!==undefined && (!policy || !Array.isArray(skills) || !skills.length || skills.length>8
      || !skills.every(validSkill) || new Set(skills.map(s=>s.name)).size!==skills.length)) throw Error('INVALID_SKILLS');
  if (!hasFields(option, [...idFields, 'model', 'image_digest', 'limits', ...(policy ? ['tool_policy'] : []), ...(skills ? ['skills'] : []),
    ...(memory ? ['memory_policy'] : []), ...(mcp ? ['mcp'] : [])])
    || !idFields.every(key => typeof option[key] === 'string' && uuid.test(option[key]))
    || typeof option.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u.test(option.model)
    || option.model.includes('://') || typeof option.image_digest !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(option.image_digest)
    || !hasFields(option.limits, limitFields) || !limitFields.every(key => Number.isSafeInteger(option.limits[key]))) {
    throw new Error('INVALID_CONFIGURATION_OPTION');
  }
  if (option.limits.wall_time_seconds < 1 || option.limits.wall_time_seconds > 120) throw new Error('HERMES_DEADLINE_OUT_OF_RANGE');
  const {vcpus,memory_mib,disk_mib,max_output_bytes}=option.limits;
  if (vcpus<1 || vcpus>128 || memory_mib<256 || memory_mib>1048576 || disk_mib<1024 || disk_mib>10485760
      || max_output_bytes<1 || max_output_bytes>1099511627776) throw new Error('INVALID_CONFIGURATION_LIMITS');
  return option;
}

// Caller holds a migrator transaction. The unique option key serializes
// concurrent imports, and even a disabled key can only name its original content.
export async function manageConfigurationOption(client, args, privateText) {
  const [action, organizationId, projectId, deploymentId, source] = args;
  if (deploymentId==='project' && args.length===5 && [organizationId,projectId].every(id=>uuid.test(id))) {
    return manageProjectTemplate(client,action,organizationId,projectId,source,privateText);
  }
  const scope = [organizationId, projectId, deploymentId];
  if (args.length !== 5 || !['approve', 'withdraw'].includes(action) || !scope.every(id => uuid.test(id))) {
    throw new Error('EXPECTED_ACTION_AND_EXACT_ORG_PROJECT_DEPLOYMENT_OPTION');
  }
  if (action === 'withdraw') {
    if (!uuid.test(source)) throw new Error('EXPECTED_OPTION_ID');
    const { rowCount } = await client.query(`UPDATE harniqo.deployment_configuration_options SET enabled=false
      WHERE (organization_id,project_id,deployment_id,option_id)=($1,$2,$3,$4)`, [...scope,source]);
    if (rowCount !== 1) throw new Error('CONFIGURATION_OPTION_NOT_FOUND');
    return { organizationId, projectId, deploymentId, optionId: source, enabled: false };
  }
  const option = validateConfigurationOption(JSON.parse(await privateText(source)));
  const budget = await client.query(`SELECT 1 FROM harniqo.workbench_project_budgets
    WHERE (organization_id,project_id,budget_policy_id)=($1,$2,$3) FOR SHARE`, [organizationId,projectId,option.budget_policy_id]);
  if (!budget.rowCount) throw new Error('CONFIGURATION_UNAVAILABLE');
  const { rowCount } = await client.query(`INSERT INTO harniqo.deployment_configuration_options AS existing (
    organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
    endpoint_ref,secret_ref,budget_policy_id,model,image_digest,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes${option.tool_policy ? ',tool_policy' : ''}${option.skills ? ',skills' : ''}${option.memory_policy ? ',memory_policy' : ''}${option.mcp ? ',mcp' : ''})
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17${option.tool_policy ? ",$18::jsonb->'tool_policy'" : ''}${option.skills ? ",$18::jsonb->'skills'" : ''}${option.memory_policy ? ",$18::jsonb->>'memory_policy'" : ''}${option.mcp ? ",$18::jsonb->'mcp'" : ''})
    ON CONFLICT (organization_id,project_id,deployment_id,option_id) DO UPDATE SET enabled=true
      WHERE (to_jsonb(existing)->>'project_template_id') IS NULL AND harniqo.configuration_option_snapshot(existing)=$18::jsonb`,
  [...scope, ...idFields.map(key => option[key]), option.model, option.image_digest,
    ...limitFields.map(key => option.limits[key]), JSON.stringify(option)]);
  if (rowCount !== 1) throw new Error('EXISTING_OPTION_DIFFERS');
  return { organizationId, projectId, deploymentId, optionId: option.option_id, enabled: true };
}

// Project-wide sharing is explicit. Individual deployment approvals remain local.
async function manageProjectTemplate(client,action,org,proj,source,privateText) {
  if (!['approve','withdraw'].includes(action)) throw Error('EXPECTED_TEMPLATE_ACTION');
  const option=action==='approve' ? validateConfigurationOption(JSON.parse(await privateText(source))) : undefined;
  const id=option?.option_id ?? source;
  if (!uuid.test(id)) throw Error('EXPECTED_OPTION_ID');
  const args=[org,proj,id];
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('managed_deployment:'||$1::text||':'||$2::text,0))",[org,proj]);
  if (option) {
    const allowed=await client.query(`SELECT 1 FROM harniqo.workbench_project_budgets
      WHERE (organization_id,project_id,budget_policy_id)=($1,$2,$3) FOR SHARE`,[org,proj,option.budget_policy_id]);
    if (!allowed.rowCount) throw Error('CONFIGURATION_UNAVAILABLE');
    const approved=await client.query(`INSERT INTO harniqo.project_configuration_templates AS t
      (organization_id,project_id,option_id,snapshot) VALUES ($1,$2,$3,$4)
      ON CONFLICT (organization_id,project_id,option_id) DO UPDATE SET enabled=true WHERE t.snapshot=excluded.snapshot`,
      [...args,JSON.stringify(option)]);
    if (!approved.rowCount) throw Error('EXISTING_OPTION_DIFFERS');
    await client.query(`SELECT harniqo.import_deployment_template(t,d.deployment_id)
      FROM harniqo.project_configuration_templates t JOIN harniqo.deployment_creation_commands d USING(organization_id,project_id)
      WHERE (t.organization_id,t.project_id,t.option_id)=($1,$2,$3) ORDER BY d.deployment_id`,args);
  } else {
    const withdrawn=await client.query(`UPDATE harniqo.project_configuration_templates SET enabled=false
      WHERE (organization_id,project_id,option_id)=($1,$2,$3)`,args);
    if (!withdrawn.rowCount) throw Error('CONFIGURATION_OPTION_NOT_FOUND');
    await client.query(`UPDATE harniqo.deployment_configuration_options SET enabled=false
      WHERE (organization_id,project_id,project_template_id)=($1,$2,$3)`,args);
  }
  return {organizationId:org,projectId:proj,optionId:id,enabled:!!option,scope:'project'};
}

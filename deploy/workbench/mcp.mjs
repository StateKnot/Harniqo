import { mcpServiceToken } from '../../apps/control-plane/provider-token.ts';
import { validatePolicy } from '../../apps/model-egress/mcp-oauth.ts';
import { inspectMcp, mcpDigest } from '../../apps/model-egress/mcp.ts';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const digest = /^[0-9a-f]{64}$/u;
function exact(o, keys) {
  return o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length
    && keys.every(k => Object.hasOwn(o,k));
}
function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

export async function mcpSecretCurrent(client, org, project, ref, version) {
  const {rows}=await client.query(`SELECT NOT EXISTS (SELECT FROM harniqo.mcp_secret_versions
    WHERE (organization_id,project_id,secret_ref,secret_version)=($1,$2,$3,$4) AND revoked_at IS NOT NULL) AS allowed`,
    [org,project,ref,version]);
  return rows[0].allowed;
}

export async function verifyInstallation(org, project, source, privateText, preview, current) {
  const spec = JSON.parse(await privateText(source));
  if (!exact(spec, ['name','version','credential_file','skills', ...(preview ? [] : ['tools','route_sha256'])])
    || !matches(spec.name, /^[a-zA-Z0-9_@][a-zA-Z0-9_@./-]{0,95}$/u)
    || !matches(spec.version, /^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$/u)
    || !Array.isArray(spec.skills) || spec.skills.length > 8
    || !spec.skills.every(s => exact(s,['name','version','sha256']) && matches(s.name,/^[a-z][a-z0-9-]{0,62}$/u)
      && matches(s.version,/^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/u) && matches(s.sha256,digest))
    || new Set(spec.skills.map(s => s.name)).size !== spec.skills.length) throw Error('INVALID_MCP_SPEC');
  if (!preview && (!Array.isArray(spec.tools) || !spec.tools.length || spec.tools.length > 32
    || !spec.tools.every(t => exact(t,['name','sha256']) && matches(t.name,/^[A-Za-z0-9_.-]{1,128}$/u) && matches(t.sha256,digest))
    || new Set(spec.tools.map(t => t.name)).size !== spec.tools.length)) throw Error('INVALID_MCP_TOOL_PINS');

  // The secret projection, not an API caller, binds a credential to its destination.
  const file = JSON.parse(await privateText(spec.credential_file,65536));
  const personal = Object.hasOwn(file,'oauth');
  if (personal) validatePolicy(file.oauth);
  if (!exact(file,[...(personal ? ['oauth','token'] : ['grant']),'organization_id','project_id','endpoint_ref','secret_ref','secret_version','url','private_addresses','ca'])
    || file.organization_id !== org || file.project_id !== project || !matches(file.endpoint_ref,uuid)
    || !matches(file.secret_ref,uuid) || !Number.isSafeInteger(file.secret_version) || file.secret_version < 1
    || !Array.isArray(file.private_addresses) || !(file.ca === null || matches(file.ca,/^-----BEGIN CERTIFICATE-----/u))
    || !matches(file.url,/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-zA-Z0-9_./~-]*$/u)
    || (personal && typeof file.token !== 'string')) throw Error('MCP_ROUTE_UNAVAILABLE');
  const url = new URL(file.url);
  if (url.href !== file.url || url.pathname.includes('//')) throw Error('INVALID_MCP_ENDPOINT');
  const {token:discoveryToken,grant,...binding} = file;
  const route_sha256 = mcpDigest(binding);
  if (!preview && spec.route_sha256 !== route_sha256) throw Error('MCP_ROUTE_CHANGED');
  const { name, version, skills } = spec;
  const { endpoint_ref, secret_ref, secret_version } = file;
  const allowed=()=>current(org,project,secret_ref,secret_version);
  const signal=AbortSignal.timeout(25000);
  const token=personal ? discoveryToken : await mcpServiceToken(spec.credential_file,grant,binding,allowed,signal);
  const observed = await inspectMcp({ id:endpoint_ref, secretRef:secret_ref, origin:url.origin, path:url.pathname,
    privateAddressExceptions:file.private_addresses, ...(file.ca ? {ca:file.ca} : {}),
    current:allowed, token:async () => token }, { name, version },signal);
  if (JSON.stringify(observed).includes(token)) throw Error('MCP_INVALID_REPLY');
  if (!preview && spec.tools.some(t => !observed.tools.some(o => t.name === o.name && t.sha256 === o.sha256))) {
    throw Error('MCP_TOOL_CHANGED');
  }
  const manifest = {name,version,endpoint_ref,secret_ref,secret_version,route_sha256,protocol:observed.protocol,
    ...(personal ? {oauth_scopes:file.oauth.scopes} : {}), skills,tools:preview ? observed.tools : spec.tools};
  return {...manifest,manifest_sha256:mcpDigest(manifest)};
}

export async function registerInstallation(client,org,project,manifest) {
  const args = [org,project,manifest.manifest_sha256,JSON.stringify(manifest)];
  await client.query(`INSERT INTO harniqo.mcp_installations(organization_id,project_id,manifest_sha256,manifest)
    SELECT $1::uuid,$2::uuid,$3,$4::jsonb WHERE EXISTS (SELECT FROM harniqo.workbench_project_budgets
      WHERE organization_id=$1 AND project_id=$2) ON CONFLICT DO NOTHING`,args);
  const {rows} = await client.query(`SELECT installation_id,verified_at FROM harniqo.mcp_installations
    WHERE (organization_id,project_id,manifest_sha256,manifest)=($1,$2,$3,$4::jsonb)
      AND revoked_at IS NULL FOR SHARE`,args);
  if (!rows.length) throw Error('MCP_REVOKED_OR_PROJECT_UNAVAILABLE');
  return {...rows[0],...manifest};
}

export async function manageMcp(args, privateText, transaction, read) {
  const [action,org,project,source] = args;
  if (args.length !== 4 || !matches(org,uuid) || !matches(project,uuid)) throw Error('INVALID_MCP_SCOPE');
  if (action === 'revoke' && matches(source,uuid)) {
    return transaction(async client => {
      const {rows} = await client.query(`UPDATE harniqo.mcp_installations SET revoked_at=coalesce(revoked_at,statement_timestamp()),
          revoked_by=coalesce(revoked_by,session_user)
        WHERE (organization_id,project_id,installation_id)=($1,$2,$3) RETURNING installation_id,revoked_at`,[org,project,source]);
      if (!rows.length) throw Error('MCP_INSTALLATION_UNAVAILABLE');
      return rows[0];
    });
  }
  if (action !== 'inspect' && action !== 'install') throw Error('INVALID_MCP_ACTION');
  // Keep all external IO outside the database transaction. Preview never writes.
  const manifest = await verifyInstallation(org,project,source,privateText,action === 'inspect',
    (...scope)=>read(client=>mcpSecretCurrent(client,...scope)));
  if (action === 'inspect') return console.log(JSON.stringify({ok:true,preview:manifest}));
  return transaction(client => registerInstallation(client,org,project,manifest));
}

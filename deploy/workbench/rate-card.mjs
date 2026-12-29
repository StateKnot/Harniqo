const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const amount = /^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,6})?$/u;
const perSecond = /^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,9})?$/u;
const rateFields = ['input_per_million', 'output_per_million', 'environment_per_second'];
const fields = ['price_version', 'previous_version', 'currency', ...rateFields];
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

// Serialize operators on the immutable revision or the pinned root profile.
export async function publishRateCard(client, args, privateText) {
  const [command, ...rest] = args;
  const pinned = command === 'publish-pinned' || command === 'withdraw-pinned';
  const action = pinned ? command.slice(0, -7) : command;
  const path = rest.pop();
  if (!['publish', 'withdraw'].includes(action) || !path || rest.length !== (pinned ? 5 : 4)
      || !rest.every(id => matches(id, uuid))) {
    throw new Error('EXPECTED_ACTION_ORG_PROJECT_DEPLOYMENT_REVISION_FILE');
  }
  const root = pinned ? rest.pop() : null;
  const spec = JSON.parse(await privateText(path));
  if (!spec || typeof spec !== 'object' || Object.keys(spec).length !== fields.length || !fields.every(k => Object.hasOwn(spec, k))
      || !matches(spec.price_version, uuid) || spec.price_version === spec.previous_version
      || (spec.previous_version !== null && !matches(spec.previous_version, uuid))) throw new Error('INVALID_PRICE_VERSION');
  const model = spec.input_per_million !== null || spec.output_per_million !== null;
  const environment = spec.environment_per_second !== null;
  if (action === 'withdraw' ? model || environment || spec.currency !== null || spec.previous_version === null
      : !matches(spec.currency, /^[A-Z]{3}$/u) || !(model || environment)
        || (model && (!matches(spec.input_per_million, amount) || !matches(spec.output_per_million, amount)))
        || (environment && !matches(spec.environment_per_second, perSecond))) throw new Error('INVALID_RATE_CARD');

  const target = pinned ? await client.query(`SELECT 1 FROM harniqo.run_targets t
    JOIN harniqo.comparison_profiles p USING(session_id, configuration_revision_id)
    JOIN harniqo.runtime_releases r ON r.id=p.release_id
    LEFT JOIN harniqo.legacy_runtime_links l USING(session_id, deployment_revision_id)
    LEFT JOIN harniqo.external_deployments x USING(session_id, deployment_revision_id)
    WHERE (t.organization_id,t.project_id,t.deployment_id,t.deployment_revision_id,t.session_id)=($1,$2,$3,$4,$5)
      AND p.release_id=coalesce(x.release_id,l.release_id) AND t.enabled AND NOT t.is_branch
      AND r.retired_at IS NULL AND NOT EXISTS (SELECT FROM harniqo.deployment_configuration_revisions
        WHERE deployment_revision_id=t.deployment_revision_id)
    FOR UPDATE OF p`, [...rest, root]) : await client.query(`SELECT 1 FROM harniqo.deployment_configuration_revisions
    WHERE (organization_id, project_id, deployment_id, deployment_revision_id) = ($1,$2,$3,$4) FOR UPDATE`, rest);
  if (!target.rowCount) throw new Error('DEPLOYMENT_REVISION_NOT_FOUND');
  const current = (await client.query(`SELECT price_version, previous_version, currency, input_per_million::text,
      output_per_million::text, environment_per_second::text FROM harniqo.rate_head($1,$2,$3,$4,$5)`,
    [...rest, root])).rows[0];
  const receipt = { deploymentRevisionId: rest[3], ...(pinned && { profileSessionId: root }),
    priceVersion: spec.price_version, enabled: action === 'publish' };
  if (current?.price_version === spec.price_version) {
    if (!fields.every(key => current[key] === spec[key])) throw new Error('RATE_CARD_VERSION_CONFLICT');
    return receipt;
  }
  if ((current?.price_version ?? null) !== spec.previous_version) throw new Error('RATE_CARD_HEAD_CHANGED');
  const result = await client.query(`INSERT INTO harniqo.deployment_rate_cards
      (organization_id, project_id, deployment_id, deployment_revision_id, price_version, previous_version,
       currency, input_per_million, output_per_million, environment_per_second, profile_session_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (price_version) DO NOTHING`,
    [...rest, ...fields.map(k => spec[k]), root]);
  if (result.rowCount !== 1) throw new Error('RATE_CARD_VERSION_CONFLICT');
  return receipt;
}

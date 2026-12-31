-- Only expose historical settings to an authorized Run reader. The current
-- deployment, credential references and the member's live grants are unrelated.
CREATE FUNCTION harniqo.run_configuration_summary(p_run uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'model',v.snapshot->'model',
    'memory_policy',v.snapshot->'memory_policy',
    'tool_policy',CASE WHEN v.snapshot ? 'tool_policy' THEN jsonb_build_object(
      'read_inputs',v.snapshot#>'{tool_policy,read_inputs}',
      'clarify',v.snapshot#>'{tool_policy,clarify}',
      'write_output',v.snapshot#>'{tool_policy,write_output}') END,
    'skills',(SELECT jsonb_agg(jsonb_build_object('name',s->'name','version',s->'version','sha256',s->'sha256') ORDER BY pos)
      FROM jsonb_array_elements(v.snapshot->'skills') WITH ORDINALITY AS skills(s,pos)),
    'mcp',(SELECT jsonb_agg(jsonb_build_object('installation_id',i->'installation_id',
      'name',i->'name','version',i->'version','manifest_sha256',i->'manifest_sha256','tools',i->'tools') ORDER BY pos)
      FROM jsonb_array_elements(v.snapshot->'mcp') WITH ORDINALITY AS pins(i,pos))
  )) FROM harniqo.runs r
    JOIN harniqo.deployment_configuration_revisions v USING
      (organization_id,project_id,deployment_revision_id,configuration_revision_id,configuration_sha256)
    JOIN harniqo.project_memberships m USING (organization_id,project_id)
    WHERE r.id=p_run AND p_run=nullif(current_setting('app.read_run_id',true),'')::uuid
      AND r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND m.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid AND m.can_read
      AND (m.principal_id=r.principal_id OR harniqo.shared_reader(r.organization_id,r.project_id))
      AND r.history_removed_at IS NULL
$$;
REVOKE ALL ON FUNCTION harniqo.run_configuration_summary(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.run_configuration_summary(uuid) TO harniqo_control;

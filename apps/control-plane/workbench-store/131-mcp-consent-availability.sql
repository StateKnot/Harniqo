-- Check deployment-level availability before adding per-member requirements.
-- An unavailable installation cannot be repaired by OAuth. Retain live grants
-- for withdrawal when a different pin or the release blocks this deployment.
CREATE OR REPLACE FUNCTION harniqo.member_session_capabilities(proj uuid,sid uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE doc jsonb:=harniqo.session_capabilities(proj,sid);
  org uuid:=current_setting('app.organization_id')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid;
  items jsonb; may_request boolean;
BEGIN
  IF doc IS NULL OR NOT doc ? 'mcp' THEN RETURN doc; END IF;
  may_request:=NOT (doc->'missing') ? 'mcp_tools' AND EXISTS (
    SELECT FROM harniqo.run_targets t JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE (t.organization_id,t.project_id,t.principal_id,t.session_id,t.deployment_revision_id)=
      (org,proj,actor,sid,(doc->>'deployment_revision_id')::uuid) AND t.enabled AND m.can_submit);
  SELECT jsonb_agg(jsonb_build_object('installation_id',i.installation_id,
    'scopes',i.manifest->'oauth_scopes','grant_id',g.grant_id) ORDER BY n) INTO items
    FROM jsonb_array_elements(doc->'mcp') WITH ORDINALITY AS pins(p,n)
    JOIN harniqo.mcp_installations i ON (i.organization_id,i.project_id,i.installation_id,i.manifest_sha256)=
      (org,proj,(p->>'installation_id')::uuid,p->>'manifest_sha256')
    LEFT JOIN harniqo.mcp_member_grants g ON g.revoked_at IS NULL AND
      (g.organization_id,g.project_id,g.principal_id,g.deployment_revision_id,g.installation_id)=
      (org,proj,actor,(doc->>'deployment_revision_id')::uuid,i.installation_id)
    WHERE i.manifest ? 'oauth_scopes' AND i.revoked_at IS NULL;
  IF items IS NULL THEN RETURN doc; END IF;
  IF items @> '[{"grant_id":null}]' AND NOT (doc->'missing') ? 'mcp_tools' THEN
    doc:=jsonb_set(doc,'{missing}',(doc->'missing')||'["mcp_tools"]'::jsonb);
  END IF;
  IF NOT may_request THEN
    SELECT jsonb_agg(item ORDER BY n) INTO items FROM jsonb_array_elements(items) WITH ORDINALITY AS a(item,n)
      WHERE item->>'grant_id' IS NOT NULL;
    IF items IS NULL THEN RETURN doc; END IF;
  END IF;
  RETURN doc||jsonb_build_object('mcp_authorizations',items);
END $$;

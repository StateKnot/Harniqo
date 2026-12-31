-- Reviewed instruction documents only. The control API never receives their bodies.
CREATE TABLE harniqo.project_skills (
  organization_id uuid NOT NULL, project_id uuid NOT NULL,
  name text NOT NULL CHECK (name COLLATE "C" ~ '^[a-z][a-z0-9-]{0,62}$'),
  version text NOT NULL CHECK (version COLLATE "C" ~ '^[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6}$'),
  content text NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 8192),
  sha256 text NOT NULL CHECK (sha256=encode(sha256(convert_to(content,'UTF8')),'hex')),
  installed_at timestamptz NOT NULL DEFAULT statement_timestamp(), installed_by name NOT NULL DEFAULT session_user,
  PRIMARY KEY(organization_id,project_id,name,version)
);
REVOKE ALL ON harniqo.project_skills FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_provisioner;
CREATE TRIGGER immutable_skill BEFORE UPDATE OR DELETE ON harniqo.project_skills
  FOR EACH ROW EXECUTE FUNCTION harniqo.keep_configuration_record();

ALTER TABLE harniqo.deployment_configuration_options ADD COLUMN skills jsonb,
  ADD CHECK (skills IS NULL OR tool_policy IS NOT NULL);

-- Preserve operator order. Reject unknown fields, foreign projects, duplicate names and stale digests.
CREATE FUNCTION harniqo.skill_documents(org uuid,proj uuid,refs jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
DECLARE docs jsonb; names int; bytes int;
BEGIN
  IF jsonb_typeof(refs)<>'array' OR jsonb_array_length(refs) NOT BETWEEN 1 AND 8 THEN
    RAISE EXCEPTION 'invalid skill references';
  END IF;
  SELECT jsonb_agg(ref||jsonb_build_object('content',s.content) ORDER BY pos),
    count(DISTINCT s.name),sum(octet_length(s.content))
    INTO docs,names,bytes FROM jsonb_array_elements(refs) WITH ORDINALITY AS item(ref,pos)
    JOIN harniqo.project_skills s ON (s.organization_id,s.project_id,s.name,s.version)=(org,proj,ref->>'name',ref->>'version')
      AND ref=jsonb_build_object('name',s.name,'version',s.version,'sha256',s.sha256);
  IF names<>jsonb_array_length(refs) OR bytes>16384 THEN RAISE EXCEPTION 'unavailable project skill'; END IF;
  RETURN docs;
END $$;
REVOKE ALL ON FUNCTION harniqo.skill_documents(uuid,uuid,jsonb) FROM PUBLIC;

CREATE FUNCTION harniqo.check_skill_references() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE option jsonb;
BEGIN
  IF TG_TABLE_NAME='deployment_configuration_options' THEN
    PERFORM harniqo.skill_documents(NEW.organization_id,NEW.project_id,NEW.skills);
  ELSE
    option:=NEW.snapshot;
    IF option ? 'skills' AND NOT (option ? 'tool_policy') THEN RAISE EXCEPTION 'explicit tool policy required'; END IF;
    PERFORM harniqo.skill_documents(NEW.organization_id,NEW.project_id,option->'skills');
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.check_skill_references() FROM PUBLIC;
CREATE TRIGGER check_skills BEFORE INSERT ON harniqo.deployment_configuration_options
  FOR EACH ROW EXECUTE FUNCTION harniqo.check_skill_references();
CREATE TRIGGER check_skills BEFORE INSERT OR UPDATE OF snapshot ON harniqo.project_configuration_templates
  FOR EACH ROW EXECUTE FUNCTION harniqo.check_skill_references();
CREATE TRIGGER check_skills BEFORE INSERT ON harniqo.deployment_configuration_revisions
  FOR EACH ROW EXECUTE FUNCTION harniqo.check_skill_references();

-- Only an authenticated preparation lease may obtain the exact pinned bytes.
ALTER FUNCTION harniqo.claim_preparation(uuid,uuid,uuid,uuid) RENAME TO claim_runtime_preparation;
REVOKE ALL ON FUNCTION harniqo.claim_runtime_preparation(uuid,uuid,uuid,uuid) FROM PUBLIC,harniqo_provisioner;
CREATE FUNCTION harniqo.claim_preparation(org uuid,proj uuid,target uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb:=harniqo.claim_runtime_preparation(org,proj,target,epoch);
BEGIN
  IF result->'option' ? 'skills' THEN
    result:=result||jsonb_build_object('skill_documents',harniqo.skill_documents(org,proj,result->'option'->'skills'));
  END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION harniqo.claim_preparation(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.claim_preparation(uuid,uuid,uuid,uuid) TO harniqo_provisioner;

CREATE OR REPLACE FUNCTION harniqo.configuration_option_snapshot(o harniqo.deployment_configuration_options) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $function$
    SELECT jsonb_build_object(
        'option_id',o.option_id,'execution_target_id',o.execution_target_id,'harness_release_id',o.harness_release_id,
        'adapter_release_id',o.adapter_release_id,'image_digest',o.image_digest,'model',o.model,
        'endpoint_ref',o.endpoint_ref,'secret_ref',o.secret_ref,'budget_policy_id',o.budget_policy_id,
        'limits',jsonb_build_object('vcpus',o.vcpus,'memory_mib',o.memory_mib,'disk_mib',o.disk_mib,
            'wall_time_seconds',o.wall_time_seconds,'max_output_bytes',o.max_output_bytes))
    || CASE WHEN o.tool_policy IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('tool_policy',o.tool_policy) END
    || CASE WHEN o.skills IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('skills',o.skills) END
$function$;

CREATE OR REPLACE FUNCTION harniqo.configuration_digest(o harniqo.deployment_configuration_options) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $function$
    SELECT encode(sha256(convert_to(concat_ws(chr(10),
        CASE WHEN o.skills IS NOT NULL THEN 'harniqo.configuration.v3'
             WHEN o.tool_policy IS NULL THEN 'harniqo.configuration.v1' ELSE 'harniqo.configuration.v2' END,o.organization_id,o.project_id,
        o.deployment_id,o.option_id,o.execution_target_id,o.harness_release_id,o.adapter_release_id,o.image_digest,
        o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,o.vcpus,o.memory_mib,o.disk_mib,
        o.wall_time_seconds,o.max_output_bytes,
        o.tool_policy->>'read_inputs',o.tool_policy->>'write_output',o.tool_policy->>'clarify',
        (SELECT string_agg((r->>'name')||'@'||(r->>'version')||':'||(r->>'sha256'),chr(10) ORDER BY n)
         FROM jsonb_array_elements(o.skills) WITH ORDINALITY AS skill(r,n))),'UTF8')),'hex')
$function$;

CREATE OR REPLACE FUNCTION harniqo.import_deployment_template(t harniqo.project_configuration_templates,dep uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE o harniqo.deployment_configuration_options;
BEGIN
  o:=jsonb_populate_record(NULL::harniqo.deployment_configuration_options,t.snapshot || (t.snapshot->'limits'));
  INSERT INTO harniqo.deployment_configuration_options AS existing
    (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
     image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes,tool_policy,skills,project_template_id)
    VALUES(t.organization_id,t.project_id,dep,t.option_id,o.execution_target_id,o.harness_release_id,o.adapter_release_id,
      o.image_digest,o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,o.vcpus,o.memory_mib,o.disk_mib,o.wall_time_seconds,o.max_output_bytes,o.tool_policy,o.skills,t.option_id)
    ON CONFLICT (organization_id,project_id,deployment_id,option_id) DO UPDATE SET enabled=true
      WHERE existing.project_template_id=t.option_id
        AND harniqo.configuration_option_snapshot(existing)=t.snapshot;
  IF NOT FOUND THEN RAISE EXCEPTION 'conflicting deployment option'; END IF;
END $$;

-- An option is an operator-approved combination. Replacing any reference or
-- limit requires a new option identity. Withdrawal preserves existing history.
CREATE TABLE harniqo.deployment_configuration_options (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    deployment_id uuid NOT NULL,
    option_id uuid NOT NULL,
    execution_target_id uuid NOT NULL,
    harness_release_id uuid NOT NULL,
    adapter_release_id uuid NOT NULL,
    image_digest text NOT NULL CHECK (image_digest ~ '^sha256:[0-9a-f]{64}$'),
    model text NOT NULL CHECK (model COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$' AND model NOT LIKE '%://%'),
    endpoint_ref uuid NOT NULL,
    secret_ref uuid NOT NULL,
    budget_policy_id uuid NOT NULL,
    vcpus integer NOT NULL CHECK (vcpus BETWEEN 1 AND 128),
    memory_mib integer NOT NULL CHECK (memory_mib BETWEEN 256 AND 1048576),
    disk_mib integer NOT NULL CHECK (disk_mib BETWEEN 1024 AND 10485760),
    wall_time_seconds integer NOT NULL CHECK (wall_time_seconds BETWEEN 1 AND 120),
    max_output_bytes bigint NOT NULL CHECK (max_output_bytes BETWEEN 1 AND 1099511627776),
    enabled boolean NOT NULL DEFAULT true,
    PRIMARY KEY (organization_id,project_id,deployment_id,option_id),
    FOREIGN KEY (organization_id,project_id,deployment_id)
        REFERENCES harniqo.deployment_admissions (organization_id,project_id,deployment_id)
);
CREATE TABLE harniqo.deployment_configuration_revisions (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    deployment_id uuid NOT NULL,
    deployment_revision_id uuid NOT NULL UNIQUE,
    configuration_revision_id uuid NOT NULL UNIQUE,
    configuration_sha256 text NOT NULL CHECK (configuration_sha256 ~ '^[0-9a-f]{64}$'),
    option_id uuid NOT NULL,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot)='object'),
    published_by uuid NOT NULL,
    published_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (organization_id,project_id,deployment_id,deployment_revision_id),
    FOREIGN KEY (organization_id,project_id,deployment_id,option_id)
        REFERENCES harniqo.deployment_configuration_options (organization_id,project_id,deployment_id,option_id)
);
CREATE TABLE harniqo.deployment_configuration_state (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    deployment_id uuid NOT NULL,
    revision bigint NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
    draft_option_id uuid,
    published_deployment_revision_id uuid,
    PRIMARY KEY (organization_id,project_id,deployment_id),
    FOREIGN KEY (organization_id,project_id,deployment_id)
        REFERENCES harniqo.deployment_admissions (organization_id,project_id,deployment_id),
    FOREIGN KEY (organization_id,project_id,deployment_id,draft_option_id)
        REFERENCES harniqo.deployment_configuration_options (organization_id,project_id,deployment_id,option_id),
    FOREIGN KEY (organization_id,project_id,deployment_id,published_deployment_revision_id)
        REFERENCES harniqo.deployment_configuration_revisions (organization_id,project_id,deployment_id,deployment_revision_id)
);
CREATE TABLE harniqo.deployment_configuration_commands (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    deployment_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{16,128}$'),
    operation text NOT NULL CHECK (operation IN ('draft','publish')),
    expected_revision bigint NOT NULL,
    option_id uuid,
    receipt jsonb NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (organization_id,project_id,principal_id,idempotency_key),
    FOREIGN KEY (organization_id,project_id,deployment_id)
        REFERENCES harniqo.deployment_configuration_state (organization_id,project_id,deployment_id)
);

DO $migration$
DECLARE relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['deployment_configuration_options','deployment_configuration_revisions',
        'deployment_configuration_state','deployment_configuration_commands'] LOOP
        EXECUTE format('ALTER TABLE harniqo.%I ENABLE ROW LEVEL SECURITY',relation);
        EXECUTE format('ALTER TABLE harniqo.%I FORCE ROW LEVEL SECURITY',relation);
        EXECUTE format('CREATE POLICY migration_owner ON harniqo.%I TO CURRENT_USER USING (true)',relation);
    END LOOP;
END
$migration$;

CREATE FUNCTION harniqo.keep_configuration_record() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $function$
BEGIN
    IF TG_TABLE_NAME='deployment_configuration_options' AND TG_OP='UPDATE'
        AND (to_jsonb(NEW)-'enabled') = (to_jsonb(OLD)-'enabled') THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'immutable configuration record';
END
$function$;
REVOKE ALL ON FUNCTION harniqo.keep_configuration_record() FROM PUBLIC;
CREATE TRIGGER immutable_option BEFORE UPDATE OR DELETE ON harniqo.deployment_configuration_options
    FOR EACH ROW EXECUTE FUNCTION harniqo.keep_configuration_record();
CREATE TRIGGER immutable_revision BEFORE UPDATE OR DELETE ON harniqo.deployment_configuration_revisions
    FOR EACH ROW EXECUTE FUNCTION harniqo.keep_configuration_record();

CREATE FUNCTION harniqo.configuration_option_snapshot(o harniqo.deployment_configuration_options) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $function$
    SELECT jsonb_build_object(
        'option_id',o.option_id,'execution_target_id',o.execution_target_id,'harness_release_id',o.harness_release_id,
        'adapter_release_id',o.adapter_release_id,'image_digest',o.image_digest,'model',o.model,
        'endpoint_ref',o.endpoint_ref,'secret_ref',o.secret_ref,'budget_policy_id',o.budget_policy_id,
        'limits',jsonb_build_object('vcpus',o.vcpus,'memory_mib',o.memory_mib,'disk_mib',o.disk_mib,
            'wall_time_seconds',o.wall_time_seconds,'max_output_bytes',o.max_output_bytes))
$function$;
REVOKE ALL ON FUNCTION harniqo.configuration_option_snapshot(harniqo.deployment_configuration_options) FROM PUBLIC;

-- All components have constrained, newline-free representations. Hash scope
-- with the snapshot so identical local identifiers cannot cross deployments.
CREATE FUNCTION harniqo.configuration_digest(o harniqo.deployment_configuration_options) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $function$
    SELECT encode(sha256(convert_to(concat_ws(chr(10),'harniqo.configuration.v1',o.organization_id,o.project_id,
        o.deployment_id,o.option_id,o.execution_target_id,o.harness_release_id,o.adapter_release_id,o.image_digest,
        o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,o.vcpus,o.memory_mib,o.disk_mib,
        o.wall_time_seconds,o.max_output_bytes),'UTF8')),'hex')
$function$;
REVOKE ALL ON FUNCTION harniqo.configuration_digest(harniqo.deployment_configuration_options) FROM PUBLIC;

-- Specialized in 017 using the actual scoped connector attestation and health.
CREATE FUNCTION harniqo.configuration_binding_ready(uuid,uuid,uuid,uuid,uuid,text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS 'SELECT false';
REVOKE ALL ON FUNCTION harniqo.configuration_binding_ready(uuid,uuid,uuid,uuid,uuid,text) FROM PUBLIC;

CREATE FUNCTION harniqo.configuration_read_access(p_project uuid,p_deployment uuid) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $function$
    SELECT CASE
      WHEN NOT EXISTS (SELECT FROM harniqo.project_memberships WHERE
        organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND project_id=p_project
        AND principal_id=nullif(current_setting('app.principal_id',true),'')::uuid AND can_read AND can_manage_deployments)
        THEN 'FORBIDDEN'
      WHEN NOT EXISTS (SELECT FROM harniqo.deployment_admissions WHERE
        organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND project_id=p_project AND deployment_id=p_deployment)
        THEN 'NOT_FOUND' END
$function$;
REVOKE ALL ON FUNCTION harniqo.configuration_read_access(uuid,uuid) FROM PUBLIC;

CREATE FUNCTION harniqo.list_configuration_options(p_project uuid,p_deployment uuid,p_after uuid,p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $function$
DECLARE error text := harniqo.configuration_read_access(p_project,p_deployment); items jsonb;
BEGIN
    IF error IS NOT NULL THEN RETURN jsonb_build_object('error',error); END IF;
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
    SELECT coalesce(jsonb_agg(item ORDER BY id),'[]'::jsonb) INTO items FROM (
        SELECT o.option_id AS id, harniqo.configuration_option_snapshot(o) AS item FROM harniqo.deployment_configuration_options o
        WHERE o.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND o.project_id=p_project
          AND o.deployment_id=p_deployment AND o.enabled AND (p_after IS NULL OR o.option_id>p_after)
          AND EXISTS (SELECT FROM harniqo.workbench_project_budgets b WHERE
              (b.organization_id,b.project_id,b.budget_policy_id)=(o.organization_id,o.project_id,o.budget_policy_id))
        ORDER BY o.option_id LIMIT p_limit+1) page;
    IF jsonb_array_length(items)>p_limit THEN
        RETURN jsonb_build_object('options',items-p_limit,'next_cursor',items->(p_limit-1)->>'option_id');
    END IF;
    RETURN jsonb_build_object('options',items,'next_cursor',null);
END
$function$;

CREATE FUNCTION harniqo.read_deployment_configuration(p_project uuid,p_deployment uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $function$
DECLARE error text := harniqo.configuration_read_access(p_project,p_deployment); result jsonb;
BEGIN
    IF error IS NOT NULL THEN RETURN jsonb_build_object('error',error); END IF;
    SELECT jsonb_build_object('deployment_id',a.deployment_id,'revision',coalesce(s.revision,0),
        'draft',CASE WHEN d.option_id IS NOT NULL THEN harniqo.configuration_option_snapshot(d) END,
        'published',CASE WHEN r.deployment_revision_id IS NOT NULL THEN jsonb_build_object(
          'configuration_revision_id',r.configuration_revision_id,'deployment_revision_id',r.deployment_revision_id,
          'configuration_sha256',r.configuration_sha256,'option',r.snapshot) END,
        'binding_status',CASE WHEN r.deployment_revision_id IS NULL THEN 'unpublished'
          WHEN o.enabled AND harniqo.configuration_binding_ready(a.organization_id,a.project_id,a.deployment_id,
            r.deployment_revision_id,r.configuration_revision_id,r.configuration_sha256) THEN 'ready'
          ELSE 'awaiting_binding' END) INTO result
    FROM harniqo.deployment_admissions a
    LEFT JOIN harniqo.deployment_configuration_state s USING (organization_id,project_id,deployment_id)
    LEFT JOIN harniqo.deployment_configuration_options d ON
        (d.organization_id,d.project_id,d.deployment_id,d.option_id)=(s.organization_id,s.project_id,s.deployment_id,s.draft_option_id)
    LEFT JOIN harniqo.deployment_configuration_revisions r ON
        (r.organization_id,r.project_id,r.deployment_id,r.deployment_revision_id)=
        (s.organization_id,s.project_id,s.deployment_id,s.published_deployment_revision_id)
    LEFT JOIN harniqo.deployment_configuration_options o ON
        (o.organization_id,o.project_id,o.deployment_id,o.option_id)=(r.organization_id,r.project_id,r.deployment_id,r.option_id)
    WHERE a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND a.project_id=p_project AND a.deployment_id=p_deployment;
    RETURN result;
END
$function$;

CREATE FUNCTION harniqo.change_deployment_configuration(p_project uuid,p_deployment uuid,p_key text,
    p_operation text,p_expected bigint,p_option uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $function$
DECLARE
    org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
    actor uuid := nullif(current_setting('app.principal_id',true),'')::uuid;
    command harniqo.deployment_configuration_commands%ROWTYPE;
    head harniqo.deployment_configuration_state%ROWTYPE;
    approved harniqo.deployment_configuration_options%ROWTYPE;
    new_deployment_revision uuid; result jsonb;
BEGIN
    IF p_operation IS NULL OR p_operation NOT IN ('draft','publish') OR (p_operation='draft')<>(p_option IS NOT NULL)
      OR p_expected IS NULL OR p_expected NOT BETWEEN 0 AND 9007199254740990 OR p_key IS NULL
      OR p_key !~ '^[A-Za-z0-9._:-]{16,128}$' THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
    PERFORM FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=(org,p_project,actor)
      AND m.can_read AND m.can_manage_deployments FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('deployment_configuration',org,p_project,actor,p_key)::text,0));
    SELECT * INTO command FROM harniqo.deployment_configuration_commands c WHERE
      (c.organization_id,c.project_id,c.principal_id,c.idempotency_key)=(org,p_project,actor,p_key);
    IF FOUND THEN
        IF (command.deployment_id,command.operation,command.expected_revision,command.option_id)
           IS DISTINCT FROM (p_deployment,p_operation,p_expected,p_option) THEN
            RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT'); END IF;
        RETURN command.receipt;
    END IF;
    PERFORM FROM harniqo.deployment_admissions a WHERE (a.organization_id,a.project_id,a.deployment_id)=
        (org,p_project,p_deployment) FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
    SELECT * INTO head FROM harniqo.deployment_configuration_state s
      WHERE (s.organization_id,s.project_id,s.deployment_id)=(org,p_project,p_deployment);
    IF coalesce(head.revision,0)<>p_expected THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
    SELECT * INTO approved FROM harniqo.deployment_configuration_options o
      WHERE (o.organization_id,o.project_id,o.deployment_id,o.option_id)=
        (org,p_project,p_deployment,CASE WHEN p_operation='draft' THEN p_option ELSE head.draft_option_id END)
        AND o.enabled FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
    -- An option keeps its original policy identity after budget rotation. New
    -- edits and publications must still use the project's current policy.
    PERFORM FROM harniqo.workbench_project_budgets b WHERE
        (b.organization_id,b.project_id,b.budget_policy_id)=(org,p_project,approved.budget_policy_id) FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
    IF p_operation='publish' THEN
        new_deployment_revision := gen_random_uuid();
        INSERT INTO harniqo.deployment_configuration_revisions
          (organization_id,project_id,deployment_id,deployment_revision_id,configuration_revision_id,configuration_sha256,option_id,snapshot,published_by)
          VALUES (org,p_project,p_deployment,new_deployment_revision,gen_random_uuid(),harniqo.configuration_digest(approved),
            approved.option_id,harniqo.configuration_option_snapshot(approved),actor);
    END IF;
    INSERT INTO harniqo.deployment_configuration_state (organization_id,project_id,deployment_id,revision,draft_option_id,published_deployment_revision_id)
      VALUES (org,p_project,p_deployment,p_expected+1,p_option,coalesce(new_deployment_revision,head.published_deployment_revision_id))
      ON CONFLICT (organization_id,project_id,deployment_id) DO UPDATE SET
        revision=excluded.revision,draft_option_id=excluded.draft_option_id,published_deployment_revision_id=excluded.published_deployment_revision_id;
    result := harniqo.read_deployment_configuration(p_project,p_deployment);
    INSERT INTO harniqo.deployment_configuration_commands
        (organization_id,project_id,deployment_id,principal_id,idempotency_key,operation,expected_revision,option_id,receipt)
        VALUES (org,p_project,p_deployment,actor,p_key,p_operation,p_expected,p_option,result);
    RETURN result;
END
$function$;
REVOKE ALL ON FUNCTION harniqo.list_configuration_options(uuid,uuid,uuid,integer),
    harniqo.read_deployment_configuration(uuid,uuid),harniqo.change_deployment_configuration(uuid,uuid,text,text,bigint,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.list_configuration_options(uuid,uuid,uuid,integer),
    harniqo.read_deployment_configuration(uuid,uuid),harniqo.change_deployment_configuration(uuid,uuid,text,text,bigint,uuid) TO harniqo_control;

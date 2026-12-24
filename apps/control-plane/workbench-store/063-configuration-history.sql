-- Deprecation is local to one deployment. Do not toggle operator approval:
-- template sync can re-enable options, and withdrawal can interrupt live bindings.
ALTER TABLE harniqo.deployment_configuration_commands
  DROP CONSTRAINT deployment_configuration_commands_operation_check,
  ADD CHECK (operation IN ('draft','publish','retire')),
  ADD CHECK (operation<>'retire' OR option_id IS NOT NULL);
CREATE UNIQUE INDEX configuration_retired_option ON harniqo.deployment_configuration_commands
  (organization_id,project_id,deployment_id,option_id) WHERE operation='retire';
CREATE TRIGGER immutable_retirement BEFORE UPDATE OR DELETE ON harniqo.deployment_configuration_commands
  FOR EACH ROW WHEN (OLD.operation='retire') EXECUTE FUNCTION harniqo.keep_configuration_record();
CREATE INDEX configuration_publication_order ON harniqo.deployment_configuration_revisions
  (organization_id,project_id,deployment_id,published_at DESC,deployment_revision_id DESC);

CREATE OR REPLACE FUNCTION harniqo.list_configuration_options(p_project uuid,p_deployment uuid,p_after uuid,p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $function$
DECLARE error text := harniqo.configuration_read_access(p_project,p_deployment); items jsonb;
BEGIN
    IF error IS NOT NULL THEN RETURN jsonb_build_object('error',error); END IF;
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
    SELECT coalesce(jsonb_agg(item ORDER BY id),'[]'::jsonb) INTO items FROM (
        SELECT o.option_id AS id, harniqo.configuration_option_snapshot(o) AS item FROM harniqo.deployment_configuration_options o
        WHERE o.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND o.project_id=p_project
          AND o.deployment_id=p_deployment AND o.enabled AND (p_after IS NULL OR o.option_id>p_after)
          AND NOT EXISTS (SELECT FROM harniqo.deployment_configuration_commands c WHERE c.operation='retire'
            AND (c.organization_id,c.project_id,c.deployment_id,c.option_id)=(o.organization_id,o.project_id,o.deployment_id,o.option_id))
          AND EXISTS (SELECT FROM harniqo.workbench_project_budgets b WHERE
              (b.organization_id,b.project_id,b.budget_policy_id)=(o.organization_id,o.project_id,o.budget_policy_id))
        ORDER BY o.option_id LIMIT p_limit+1) page;
    IF jsonb_array_length(items)>p_limit THEN
        RETURN jsonb_build_object('options',items-p_limit,'next_cursor',items->(p_limit-1)->>'option_id');
    END IF;
    RETURN jsonb_build_object('options',items,'next_cursor',null);
END
$function$;

CREATE OR REPLACE FUNCTION harniqo.change_deployment_configuration(p_project uuid,p_deployment uuid,p_key text,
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
    IF p_operation IS NULL OR p_operation NOT IN ('draft','publish','retire') OR (p_operation<>'publish')<>(p_option IS NOT NULL)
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
    -- Share the deployment lock, revision check and command replay path with publication.
    IF EXISTS (SELECT FROM harniqo.deployment_configuration_commands c WHERE c.operation='retire'
        AND (c.organization_id,c.project_id,c.deployment_id,c.option_id)=
          (org,p_project,p_deployment,coalesce(p_option,head.draft_option_id)))
      THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
    IF p_operation='retire' THEN
        IF NOT EXISTS (SELECT FROM harniqo.deployment_configuration_revisions r WHERE
          (r.organization_id,r.project_id,r.deployment_id,r.option_id)=(org,p_project,p_deployment,p_option))
          THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
        IF p_option=head.draft_option_id OR EXISTS (
          SELECT FROM harniqo.deployment_configuration_revisions r
          WHERE r.deployment_revision_id=head.published_deployment_revision_id AND r.option_id=p_option)
          THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
        UPDATE harniqo.deployment_configuration_state SET revision=p_expected+1
          WHERE (organization_id,project_id,deployment_id)=(org,p_project,p_deployment);
    ELSE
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
    END IF;
    result := harniqo.read_deployment_configuration(p_project,p_deployment);
    INSERT INTO harniqo.deployment_configuration_commands
        (organization_id,project_id,deployment_id,principal_id,idempotency_key,operation,expected_revision,option_id,receipt)
        VALUES (org,p_project,p_deployment,actor,p_key,p_operation,p_expected,p_option,result);
    RETURN result;
END
$function$;

CREATE FUNCTION harniqo.configuration_history(proj uuid,dep uuid,after_id uuid,page_size integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  problem text:=harniqo.configuration_read_access(proj,dep);
  boundary timestamptz; items jsonb;
BEGIN
  IF problem IS NOT NULL THEN RETURN jsonb_build_object('error',problem); END IF;
  IF page_size IS NULL OR page_size NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  IF after_id IS NOT NULL THEN
    SELECT published_at INTO boundary FROM harniqo.deployment_configuration_revisions
      WHERE (organization_id,project_id,deployment_id,deployment_revision_id)=(org,proj,dep,after_id);
    IF NOT FOUND THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'deployment_revision_id',r.deployment_revision_id,'configuration_revision_id',r.configuration_revision_id,
    'configuration_sha256',r.configuration_sha256,'option',r.snapshot,'published_by',r.published_by,
    'published_at',to_char(r.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'retirement',CASE WHEN c.principal_id IS NOT NULL THEN jsonb_build_object('principal_id',c.principal_id,
      'recorded_at',to_char(c.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) END
    ) ORDER BY r.published_at DESC,r.deployment_revision_id DESC),'[]'::jsonb) INTO items
  FROM (SELECT * FROM harniqo.deployment_configuration_revisions
    WHERE (organization_id,project_id,deployment_id)=(org,proj,dep)
      AND (after_id IS NULL OR (published_at,deployment_revision_id)<(boundary,after_id))
    ORDER BY published_at DESC,deployment_revision_id DESC LIMIT page_size+1) r
  LEFT JOIN harniqo.deployment_configuration_commands c ON c.operation='retire'
    AND (c.organization_id,c.project_id,c.deployment_id,c.option_id)=(r.organization_id,r.project_id,r.deployment_id,r.option_id);
  RETURN jsonb_build_object('deployment_id',dep,'revisions',items-page_size,
    'next_cursor',CASE WHEN jsonb_array_length(items)>page_size THEN items->(page_size-1)->>'deployment_revision_id' END);
END $$;
REVOKE ALL ON FUNCTION harniqo.configuration_history(uuid,uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.configuration_history(uuid,uuid,uuid,integer) TO harniqo_control;

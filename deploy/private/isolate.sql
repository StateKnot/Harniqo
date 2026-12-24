-- Run only on an offline, freshly reconstructed control volume, as its cluster owner.
CREATE SCHEMA IF NOT EXISTS harniqo_recovery AUTHORIZATION harniqo_admin;
REVOKE ALL ON SCHEMA harniqo_recovery FROM PUBLIC;
CREATE TABLE IF NOT EXISTS harniqo_recovery.sites (
    generation bigint PRIMARY KEY CHECK(generation BETWEEN 1 AND 9007199254740991),
    platform uuid NOT NULL, prior_epoch uuid NOT NULL, epoch uuid NOT NULL UNIQUE,
    snapshot text NOT NULL, issuer text NOT NULL, prior_issuer text NOT NULL,
    config_sha256 text NOT NULL, prepared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    activated_at timestamptz, evidence jsonb,
    CHECK(prior_epoch<>epoch AND (activated_at IS NULL)=(evidence IS NULL))
);
CREATE TABLE IF NOT EXISTS harniqo_recovery.review (
    generation bigint NOT NULL REFERENCES harniqo_recovery.sites,
    kind text NOT NULL, reference text NOT NULL, writer boolean NOT NULL, details jsonb NOT NULL,
    PRIMARY KEY (generation,kind,reference)
);
CREATE TABLE IF NOT EXISTS harniqo_recovery.decisions (
    generation bigint NOT NULL, kind text NOT NULL, reference text NOT NULL,
    evidence_sha256 text NOT NULL CHECK(evidence_sha256 ~ '^[0-9a-f]{64}$'),
    outcome text NOT NULL CHECK(outcome IN ('confirmed','unused','disputed')),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY(generation,kind,reference) REFERENCES harniqo_recovery.review,
    PRIMARY KEY (generation,kind,reference,evidence_sha256)
);
DO $$
DECLARE g bigint; prior uuid; pid uuid; latest harniqo_recovery.sites; r record;
BEGIN
    SELECT (data->>'generation')::bigint,(data->>'prior')::uuid,(data->>'platform')::uuid
        INTO STRICT g,prior,pid FROM recovery_input;
    SELECT * INTO latest FROM harniqo_recovery.sites ORDER BY generation DESC LIMIT 1;
    IF FOUND AND (latest.activated_at IS NULL OR latest.epoch<>prior OR latest.platform<>pid) THEN
        RAISE EXCEPTION 'incompatible recovery history';
    END IF;
    IF g<=greatest(0, latest.generation, (SELECT max(recovery_generation) FROM harniqo.runner_vm_slots),
          (SELECT max(recovery_generation) FROM harniqo.verification_slots),
          (SELECT max((pins->>'recovery_generation')::bigint) FROM harniqo.vm_preparation_hosts))
       OR EXISTS(SELECT FROM harniqo.saas_site WHERE platform_id<>pid OR platform_epoch<>prior) THEN
        RAISE EXCEPTION 'stale recovery generation or wrong platform';
    END IF;
    IF EXISTS(SELECT FROM pg_roles WHERE rolcanlogin AND rolname NOT IN
       ('harniqo_admin','harniqo_migrator','harniqo_worker','harniqo_control','harniqo_provisioner',
        'harniqo_runner_api','harniqo_runner_operator','harniqo_model_gateway')) THEN
        RAISE EXCEPTION 'unexpected cluster login';
    END IF;
    INSERT INTO harniqo_recovery.sites(generation,platform,prior_epoch,epoch,snapshot,issuer,prior_issuer,config_sha256)
      SELECT g,pid,prior,(data->>'epoch')::uuid,data->>'snapshot',data->>'issuer',data->>'priorIssuer',data->>'config' FROM recovery_input;

    -- Log identifiers and evidence gaps only. No prompts, payloads, tokens or original grants.
    INSERT INTO harniqo_recovery.review
      SELECT g,'site',pid,true,jsonb_build_object('prior_epoch',prior)
      UNION ALL SELECT g,'runner',runner_id,true,jsonb_build_object('target',execution_target_id)
        FROM harniqo.runner_registrations WHERE revoked_at IS NULL
      UNION ALL SELECT g,'workspace',resource_id,true,jsonb_build_object('workspace',workspace_id,'runner',runner_id)
        FROM harniqo.runner_vm_slots
      UNION ALL SELECT g,'attempt',attempt_id,true,jsonb_build_object('run',run_id,'workspace',workspace_id)
        FROM harniqo.hermes_attempts WHERE released_at IS NULL
      UNION ALL SELECT g,'assignment',id,true,jsonb_build_object('run',run_id,'resource',resource_identity,'runner',runner_id)
        FROM harniqo.runner_assignments WHERE terminal_result IS NULL
      UNION ALL SELECT g,'grader',verification_attempt_id,true,jsonb_build_object('resource',resource_id,'runner',runner_id)
        FROM harniqo.verification_leases WHERE finished_at IS NULL
      UNION ALL SELECT g,'preparation',preparation_id,true,jsonb_build_object('workspace',workspace_id,'state',state)
        FROM harniqo.deployment_preparations WHERE state IN ('preparing','cleaning','awaiting_binding')
          OR (vm_slot IS NOT NULL AND state<>'cleaned' AND platform_epoch=prior);
    INSERT INTO harniqo_recovery.review
      SELECT g,'gap',pid,false,jsonb_build_object('since',data->>'started') FROM recovery_input
      UNION ALL SELECT g,'run',id,false,jsonb_build_object('state',state,'project',project_id,'session',session_id)
        FROM harniqo.runs WHERE ended_at IS NULL
      UNION ALL SELECT g,'provider',request_id,false,jsonb_build_object('run',run_id,'attempt',attempt_id)
        FROM harniqo.workspace_model_requests WHERE response_at IS NULL
      UNION ALL SELECT g,'model_check',check_id,false,jsonb_build_object('project',project_id)
        FROM harniqo.model_checks WHERE completed_at IS NULL
      UNION ALL SELECT g,'verification',a.id,false,jsonb_build_object('run',a.run_id,'project',a.project_id)
        FROM harniqo.verification_attempts a LEFT JOIN harniqo.score_results s ON s.verification_attempt_id=a.id
        WHERE s.verification_attempt_id IS NULL
      UNION ALL SELECT g,'spend',run_id,false,jsonb_build_object('state',state)
        FROM harniqo.run_spend_holds WHERE state IN ('reserved','awaiting_bill')
      UNION ALL SELECT g,CASE WHEN judge THEN 'judge_budget' ELSE 'grading_budget' END,run_id,false,jsonb_build_object('state',state)
        FROM harniqo.verification_spend_holds WHERE state IN ('reserved','awaiting_bill');

    FOR r IN SELECT rolname FROM pg_roles WHERE rolcanlogin AND rolname<>'harniqo_admin' LOOP
        EXECUTE format('ALTER ROLE %I NOLOGIN PASSWORD NULL',r.rolname);
    END LOOP;
    ALTER ROLE harniqo_admin PASSWORD NULL;
    UPDATE harniqo.runner_registrations SET revoked_at=clock_timestamp(),capacity=0,heartbeat_until=NULL,
        rotation_proof=NULL,rotation_proof_expires_at=NULL WHERE revoked_at IS NULL;
    DELETE FROM harniqo.runner_offers;
    DELETE FROM harniqo.dispatch_workers;
    DELETE FROM harniqo.deployment_preparation_hosts;
    UPDATE harniqo.hermes_execution_bindings SET enabled=false,ready_until=NULL;
    -- Preserve pending rebuilds across a second disaster. Never infer eligibility
    -- from historic disabled sessions. The original session stays read-only.
    UPDATE harniqo.recovery_roots SET platform_epoch=(SELECT (data->>'epoch')::uuid FROM recovery_input)
      WHERE platform_epoch=prior AND replacement_session_id IS NULL;
    -- Another failure can occur between a grant and the first VM claim.
    -- No new disk exists yet. Keep the previous verified installation pin.
    INSERT INTO harniqo.recovery_roots(source_session_id,platform_epoch,installation)
      SELECT t.session_id,(data->>'epoch')::uuid,
        CASE WHEN p.vm_slot IS NULL AND p.state<>'cleaned' THEN parent.installation
             ELSE data->'archives'->(t.workspace_id::text) END
      FROM harniqo.run_targets t CROSS JOIN recovery_input
        LEFT JOIN harniqo.deployment_preparations p ON p.workspace_id=t.workspace_id
        LEFT JOIN harniqo.recovery_roots parent ON parent.replacement_session_id=t.session_id
      WHERE t.enabled AND NOT t.is_branch;
    IF EXISTS (
      SELECT FROM harniqo.recovery_roots h JOIN harniqo.run_targets t ON t.session_id=h.source_session_id
        JOIN harniqo.deployment_preparations p ON p.workspace_id=t.workspace_id
        JOIN harniqo.deployment_configuration_revisions c ON c.deployment_revision_id=t.deployment_revision_id
      WHERE t.enabled AND p.vm_slot IS NOT NULL AND p.state<>'cleaned'
        AND (h.installation->>'principal_id',h.installation->>'source_revision_id',h.installation->>'target_sha256',
             h.installation#>>'{archive,workspace_id}') IS DISTINCT FROM
            (t.principal_id::text,t.deployment_revision_id::text,c.configuration_sha256,t.workspace_id::text)
    ) THEN RAISE EXCEPTION 'missing or mismatched managed workspace archive'; END IF;
    UPDATE harniqo.run_targets SET enabled=false WHERE enabled;
    UPDATE harniqo.verification_slots SET enabled=false WHERE enabled;
    UPDATE harniqo.runner_assignments SET expires_at=least(expires_at,clock_timestamp()) WHERE terminal_result IS NULL;
    UPDATE harniqo.verification_leases SET expires_at=least(expires_at,clock_timestamp()) WHERE finished_at IS NULL;
    UPDATE harniqo.mcp_member_grants SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
    DELETE FROM harniqo.mcp_consent_tickets WHERE cleanup_after IS NULL;
    UPDATE harniqo.deployment_preparations SET lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL
        WHERE lease_token IS NOT NULL;
END $$;

-- A separate, attested operation. Do not infer actual process death from an expired lease.
DO $$
DECLARE s harniqo_recovery.sites; doc jsonb; rid uuid;
BEGIN
    SELECT data INTO STRICT doc FROM recovery_input;
    SELECT * INTO STRICT s FROM harniqo_recovery.sites ORDER BY generation DESC LIMIT 1 FOR UPDATE;
    IF s.activated_at IS NOT NULL OR s.epoch IS DISTINCT FROM (doc->>'epoch')::uuid
        OR s.snapshot IS DISTINCT FROM doc->>'snapshot' OR s.issuer IS DISTINCT FROM doc->>'issuer'
        OR s.config_sha256 IS DISTINCT FROM doc->>'config'
        OR s.generation IS DISTINCT FROM (doc->>'generation')::bigint
        OR s.platform IS DISTINCT FROM (doc->>'platform')::uuid
        OR s.prior_epoch IS DISTINCT FROM (doc->>'prior')::uuid
        OR jsonb_typeof(doc->'proofs') IS DISTINCT FROM 'object'
        OR EXISTS(SELECT FROM harniqo_recovery.review r WHERE r.generation=s.generation AND writer
          AND coalesce(doc->'proofs'->>(r.kind||'/'||r.reference),'') !~ '^[0-9a-f]{64}$')
        OR (SELECT count(*) FROM jsonb_object_keys(doc->'proofs'))<>
           (SELECT count(*) FROM harniqo_recovery.review WHERE generation=s.generation AND writer) THEN
        RAISE EXCEPTION 'incorrect recovery identity or incomplete stop evidence';
    END IF;

    -- A pre-start image may be older than the provider request. Put all outstanding
    -- holds into billing review before the ordinary terminal-state triggers run.
    WITH pending AS (
      UPDATE harniqo.run_spend_holds SET state='awaiting_bill' WHERE state='reserved'
        RETURNING revision_id
    ), tally AS (
      SELECT v.organization_id,v.project_id,count(*) AS n FROM pending JOIN harniqo.project_spend_revisions v
        USING(revision_id) GROUP BY v.organization_id,v.project_id
    ) UPDATE harniqo.project_spend_accounts a SET awaiting_bills=awaiting_bills+t.n FROM tally t
        WHERE (a.organization_id,a.project_id)=(t.organization_id,t.project_id);
    CREATE TEMP TABLE recovery_grading ON COMMIT DROP AS
        SELECT run_id,judge FROM harniqo.verification_spend_holds WHERE state='reserved';

    UPDATE harniqo.runner_assignments SET terminal_result=jsonb_build_object('site_recovery',s.epoch)
        WHERE terminal_result IS NULL;
    UPDATE harniqo.harbor_exchanges SET token=NULL,due='infinity' WHERE disposition IS NULL;
    FOR rid IN SELECT id FROM harniqo.runs WHERE ended_at IS NULL LOOP
        PERFORM harniqo.runner_status(rid,'failed','');
    END LOOP;
    -- Harbor may infer no grading was needed from a rolled-back exchange.
    -- Keep the grade reservation until the actual external outcome is reconciled.
    WITH restored AS (
      UPDATE harniqo.verification_spend_holds h SET state='reserved' FROM recovery_grading r
        WHERE h.state='released' AND (h.run_id,h.judge)=(r.run_id,r.judge) RETURNING h.revision_id
    ), tally AS (
      SELECT v.organization_id,v.project_id,sum(v.per_verification_hold) AS amount
        FROM restored JOIN harniqo.project_spend_revisions v USING(revision_id)
        GROUP BY v.organization_id,v.project_id
    ) UPDATE harniqo.project_spend_accounts a SET held=held+t.amount FROM tally t
        WHERE (a.organization_id,a.project_id)=(t.organization_id,t.project_id);

    UPDATE harniqo_queue.job SET state='cancelled',completed_on=clock_timestamp()
      WHERE name='harniqo-workbench-run' AND state IN ('created','retry','active');
    UPDATE harniqo.comparison_jobs SET issue='CANCELLED' WHERE issue IS NULL AND run_id IS NULL;
    UPDATE harniqo.trial_jobs SET issue='CANCELLED',claim=NULL,waiting=NULL WHERE issue IS NULL AND run_id IS NULL;
    UPDATE harniqo.model_checks SET lease=gen_random_uuid(),result='unreachable',completed_at=clock_timestamp()
      WHERE completed_at IS NULL;
    UPDATE harniqo.deployment_rollouts SET state='cancelled',changed_at=clock_timestamp()
      WHERE state NOT IN ('completed','cancelled');
    UPDATE harniqo.deployment_preparations SET state='failed',diagnostic_code='target_offline',
      revision=revision+1,changed_at=clock_timestamp()
      WHERE state NOT IN ('failed','cleaned','cleanup_failed');
    UPDATE harniqo.saas_site SET platform_epoch=s.epoch;
    UPDATE harniqo_recovery.sites SET activated_at=clock_timestamp(),evidence=doc->'proofs' WHERE generation=s.generation;
END $$;

-- The recovered cluster must not accept a previously issued enrollment, old
-- platform binding, old broker issuer, or an operator-supplied lower generation.
CREATE OR REPLACE FUNCTION harniqo_recovery.guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE site harniqo_recovery.sites; k text; g bigint;
BEGIN
    SELECT * INTO STRICT site FROM harniqo_recovery.sites ORDER BY generation DESC LIMIT 1;
    IF TG_TABLE_NAME IN ('verification_slots','runner_vm_slots') THEN
        k:=NEW.issuer_id; g:=NEW.recovery_generation;
    ELSIF TG_TABLE_NAME='vm_preparation_hosts' THEN
        k:=NEW.pins->>'issuer_id'; g:=(NEW.pins->>'recovery_generation')::bigint;
    END IF;
    IF TG_TABLE_NAME IN ('verification_slots','runner_vm_slots','vm_preparation_hosts') THEN
        IF g IS DISTINCT FROM site.generation OR NOT EXISTS(
          SELECT FROM harniqo.runner_registrations WHERE runner_id=NEW.runner_id
            AND platform_epoch=site.epoch AND revoked_at IS NULL)
          OR (TG_TABLE_NAME<>'verification_slots' AND k IS DISTINCT FROM site.issuer)
          OR (TG_TABLE_NAME='verification_slots' AND (EXISTS(
            SELECT FROM harniqo_recovery.sites WHERE k IN (issuer,prior_issuer)) OR EXISTS(
            SELECT FROM harniqo.verification_slots WHERE issuer_id=k AND recovery_generation<>site.generation))) THEN
            RAISE EXCEPTION 'invalid recovery issuer or generation';
        END IF;
    ELSIF NEW.platform_epoch IS DISTINCT FROM site.epoch THEN
        RAISE EXCEPTION 'obsolete execution authority';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo_recovery.guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER recovery_registration BEFORE INSERT OR UPDATE OF platform_epoch,revoked_at ON harniqo.runner_registrations
    FOR EACH ROW WHEN (NEW.revoked_at IS NULL) EXECUTE FUNCTION harniqo_recovery.guard();
CREATE OR REPLACE TRIGGER recovery_binding BEFORE INSERT OR UPDATE OF enabled,platform_epoch ON harniqo.hermes_execution_bindings
    FOR EACH ROW WHEN (NEW.enabled) EXECUTE FUNCTION harniqo_recovery.guard();
CREATE OR REPLACE TRIGGER recovery_preparer BEFORE INSERT OR UPDATE ON harniqo.deployment_preparation_hosts
    FOR EACH ROW EXECUTE FUNCTION harniqo_recovery.guard();
CREATE OR REPLACE TRIGGER recovery_vm_host BEFORE INSERT OR UPDATE ON harniqo.vm_preparation_hosts
    FOR EACH ROW EXECUTE FUNCTION harniqo_recovery.guard();
CREATE OR REPLACE TRIGGER recovery_vm BEFORE INSERT OR UPDATE OF issuer_id,recovery_generation,runner_id ON harniqo.runner_vm_slots
    FOR EACH ROW EXECUTE FUNCTION harniqo_recovery.guard();
CREATE OR REPLACE TRIGGER recovery_grader BEFORE INSERT OR UPDATE ON harniqo.verification_slots
    FOR EACH ROW WHEN (NEW.enabled) EXECUTE FUNCTION harniqo_recovery.guard();

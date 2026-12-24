-- Freeze request ceilings per Run, independently of the process that owns
-- a particular HTTP connection. Never turn a missing upstream receipt into
-- another available request. No prompt or provider secret enters this ledger.
ALTER TABLE harniqo.workspace_model_gateways
  ADD COLUMN max_requests integer NOT NULL DEFAULT 32 CHECK (max_requests BETWEEN 1 AND 10000),
  ADD COLUMN max_request_tokens integer NOT NULL DEFAULT 4096 CHECK (max_request_tokens BETWEEN 1 AND 1048576),
  ADD COLUMN max_output_tokens integer NOT NULL DEFAULT 65536 CHECK (max_output_tokens BETWEEN max_request_tokens AND 1000000000);

CREATE TABLE harniqo.run_model_budgets (
    run_id uuid PRIMARY KEY REFERENCES harniqo.workbench_budget_reservations(run_id),
    resource_id uuid NOT NULL REFERENCES harniqo.workspace_model_gateways(resource_id),
    max_requests integer NOT NULL,
    max_request_tokens integer NOT NULL,
    max_output_tokens integer NOT NULL,
    authorized_requests integer NOT NULL DEFAULT 0 CHECK (authorized_requests BETWEEN 0 AND max_requests),
    reserved_output_tokens integer NOT NULL DEFAULT 0 CHECK (reserved_output_tokens BETWEEN 0 AND max_output_tokens),
    confirmed_responses integer NOT NULL DEFAULT 0 CHECK (confirmed_responses BETWEEN 0 AND authorized_requests),
    last_denial text CHECK (last_denial IN ('request_limit','output_limit'))
);
CREATE TABLE harniqo.workspace_model_requests (
    request_id uuid PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES harniqo.run_model_budgets(run_id),
    attempt_id uuid NOT NULL REFERENCES harniqo.hermes_attempts(attempt_id),
    output_tokens integer NOT NULL CHECK (output_tokens > 0),
    authorized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    response_at timestamptz
);
ALTER TABLE harniqo.run_model_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.run_model_budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.run_model_budgets TO CURRENT_USER USING (true);
CREATE POLICY run_read ON harniqo.run_model_budgets FOR SELECT TO harniqo_control USING (
    EXISTS (SELECT FROM harniqo.runs r WHERE r.id = run_model_budgets.run_id)
);
GRANT SELECT (run_id, max_requests, max_request_tokens, max_output_tokens, authorized_requests,
    reserved_output_tokens, confirmed_responses, last_denial) ON harniqo.run_model_budgets TO harniqo_control;
REVOKE ALL ON harniqo.workspace_model_requests FROM PUBLIC;

CREATE FUNCTION harniqo.freeze_model_budget() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $function$
BEGIN
    INSERT INTO harniqo.run_model_budgets(run_id,resource_id,max_requests,max_request_tokens,max_output_tokens)
      SELECT r.id,g.resource_id,g.max_requests,g.max_request_tokens,g.max_output_tokens
      FROM harniqo.runs r JOIN harniqo.runner_vm_slots s ON s.route_id=r.runner_route_id
      JOIN harniqo.workspace_model_gateways g USING(resource_id)
      WHERE r.id=NEW.run_id;
    IF NOT FOUND AND EXISTS (SELECT FROM harniqo.runs r JOIN harniqo.runner_vm_slots s
          ON s.route_id=r.runner_route_id WHERE r.id=NEW.run_id) THEN
        RAISE EXCEPTION 'workspace_gateway_unavailable' USING ERRCODE='HQ017';
    END IF;
    RETURN NULL;
END
$function$;
REVOKE ALL ON FUNCTION harniqo.freeze_model_budget() FROM PUBLIC;
CREATE TRIGGER freeze_model_budget AFTER INSERT ON harniqo.workbench_budget_reservations
  FOR EACH ROW EXECUTE FUNCTION harniqo.freeze_model_budget();

-- Requests already in flight under the previous binary cannot be reconstructed.
-- A rolling update must drain those VM sessions before cutting over the gateway.
DO $migration$
BEGIN
    IF EXISTS (SELECT FROM harniqo.runs r JOIN harniqo.runner_vm_slots s ON s.route_id=r.runner_route_id
                 WHERE r.ended_at IS NULL) THEN
        RAISE EXCEPTION 'drain_workspace_model_requests_before_upgrade';
    END IF;
END
$migration$;
ALTER FUNCTION harniqo.current_workspace_model(uuid) RENAME TO workspace_model_authority;
REVOKE EXECUTE ON FUNCTION harniqo.workspace_model_authority(uuid) FROM harniqo_model_gateway;
-- Change the RPC name too, so an older gateway cannot read a scope and
-- forward a new Run without reserving its request budget.
CREATE FUNCTION harniqo.metered_workspace_model(resource uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $function$
    WITH current_scope AS MATERIALIZED (SELECT harniqo.workspace_model_authority(resource) AS claim)
    SELECT claim || jsonb_build_object('maxRequestTokens',b.max_request_tokens,
      'remainingOutputTokens',b.max_output_tokens-b.reserved_output_tokens)
    FROM current_scope JOIN harniqo.run_model_budgets b ON b.run_id=(claim->>'runId')::uuid AND b.resource_id=resource
$function$;

CREATE FUNCTION harniqo.reserve_model_dispatch(resource uuid, attempt uuid, request uuid, output_cap integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $function$
DECLARE claim jsonb; b harniqo.run_model_budgets%ROWTYPE;
BEGIN
    claim:=harniqo.workspace_model_authority(resource);
    IF claim IS NULL OR attempt IS NULL OR request IS NULL OR output_cap IS NULL OR output_cap<1
      OR (claim->>'attemptId')::uuid IS DISTINCT FROM attempt THEN RETURN false; END IF;
    SELECT * INTO b FROM harniqo.run_model_budgets
      WHERE run_id=(claim->>'runId')::uuid AND resource_id=resource FOR UPDATE;
    IF NOT FOUND OR (harniqo.workspace_model_authority(resource)->>'attemptId')::uuid IS DISTINCT FROM attempt
      THEN RETURN false; END IF;
    IF b.authorized_requests>=b.max_requests OR output_cap>b.max_request_tokens
       OR output_cap>b.max_output_tokens-b.reserved_output_tokens THEN
        UPDATE harniqo.run_model_budgets SET last_denial=CASE WHEN b.authorized_requests>=b.max_requests
          THEN 'request_limit' ELSE 'output_limit' END WHERE run_id=b.run_id;
        RETURN false;
    END IF;
    INSERT INTO harniqo.workspace_model_requests(request_id,run_id,attempt_id,output_tokens)
      VALUES(request,b.run_id,attempt,output_cap) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE harniqo.run_model_budgets SET authorized_requests=authorized_requests+1,
        reserved_output_tokens=reserved_output_tokens+output_cap WHERE run_id=b.run_id;
    RETURN true;
END
$function$;

-- A transport receipt is independent of lease lifetime and is not a bill.
CREATE FUNCTION harniqo.confirm_model_response(resource uuid, attempt uuid, request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $function$
DECLARE bound_run uuid;
BEGIN
    UPDATE harniqo.workspace_model_requests m SET response_at=clock_timestamp()
    FROM harniqo.run_model_budgets b JOIN harniqo.workspace_model_gateways g USING(resource_id)
    WHERE g.gateway_login=session_user AND g.resource_id=resource AND m.run_id=b.run_id
      AND m.attempt_id=attempt AND m.request_id=request AND m.response_at IS NULL
    RETURNING m.run_id INTO bound_run;
    IF FOUND THEN
        UPDATE harniqo.run_model_budgets SET confirmed_responses=confirmed_responses+1 WHERE run_id=bound_run;
    END IF;
END
$function$;
REVOKE ALL ON FUNCTION harniqo.metered_workspace_model(uuid), harniqo.reserve_model_dispatch(uuid,uuid,uuid,integer),
    harniqo.confirm_model_response(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.metered_workspace_model(uuid), harniqo.reserve_model_dispatch(uuid,uuid,uuid,integer),
    harniqo.confirm_model_response(uuid,uuid,uuid) TO harniqo_model_gateway;

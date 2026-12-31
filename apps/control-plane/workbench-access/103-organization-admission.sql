-- API admission belongs to the configured organization, never to a JWT claim
-- or a request parameter. Private installations do not need a policy row.
CREATE TABLE harniqo.organization_admission (
    organization_id uuid PRIMARY KEY,
    state text NOT NULL CHECK (state IN ('pending','active','suspended','retired')),
    revision integer NOT NULL CHECK (revision>0),
    requests_per_minute integer NOT NULL CHECK (requests_per_minute BETWEEN 1 AND 600000),
    burst integer NOT NULL CHECK (burst BETWEEN 1 AND 10000),
    tokens numeric NOT NULL CHECK (tokens BETWEEN 0 AND burst),
    updated_at timestamptz NOT NULL
);

CREATE TABLE harniqo.organization_admission_history (
    organization_id uuid NOT NULL REFERENCES harniqo.organization_admission,
    revision integer NOT NULL,
    state text NOT NULL,
    requests_per_minute integer NOT NULL,
    burst integer NOT NULL,
    change_ref text NOT NULL CHECK (change_ref ~ '^[a-zA-Z0-9_.-]{1,96}$'),
    changed_by name NOT NULL DEFAULT session_user,
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id,revision),
    UNIQUE (organization_id,change_ref)
);

-- Only the migration operator can change state. Retire closes access permanently,
-- without deleting evidence or terminating active work without a stop receipt.
CREATE FUNCTION harniqo.change_organization_admission(
    org uuid, action text, expected integer, change_ref text, rpm integer, capacity integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,harniqo AS $$
DECLARE
    policy harniqo.organization_admission;
    next_state text;
BEGIN
    IF action='register' AND expected=0 THEN
        IF NOT EXISTS (SELECT FROM harniqo.external_identities WHERE organization_id=org AND enabled) THEN
            RAISE EXCEPTION 'organization_not_provisioned';
        END IF;
        INSERT INTO harniqo.organization_admission VALUES(org,'pending',1,rpm,capacity,capacity,clock_timestamp())
            RETURNING * INTO policy;
    ELSE
        SELECT * INTO policy FROM harniqo.organization_admission WHERE organization_id=org FOR UPDATE;
        IF NOT FOUND OR expected IS DISTINCT FROM policy.revision THEN RAISE EXCEPTION 'stale_organization_revision'; END IF;
        next_state := CASE
          WHEN action='activate' AND policy.state='pending' THEN 'active'
          WHEN action='suspend' AND policy.state='active' THEN 'suspended'
          WHEN action='resume' AND policy.state='suspended' THEN 'active'
          WHEN action='retire' AND policy.state IN ('pending','suspended') THEN 'retired'
          WHEN action='limits' AND policy.state<>'retired' THEN policy.state
        END;
        IF next_state IS NULL OR (action='limits' AND (rpm IS NULL OR capacity IS NULL))
          OR (action<>'limits' AND (rpm IS NOT NULL OR capacity IS NOT NULL)) THEN
            RAISE EXCEPTION 'invalid_organization_transition';
        END IF;
        UPDATE harniqo.organization_admission SET state=next_state,revision=revision+1,
          requests_per_minute=coalesce(rpm,requests_per_minute),burst=coalesce(capacity,burst),
          tokens=CASE WHEN next_state='active' AND action<>'limits' THEN burst ELSE least(tokens,capacity) END,
          updated_at=clock_timestamp()
        WHERE organization_id=org RETURNING * INTO policy;
    END IF;
    INSERT INTO harniqo.organization_admission_history
      (organization_id,revision,state,requests_per_minute,burst,change_ref)
      VALUES(org,policy.revision,policy.state,policy.requests_per_minute,policy.burst,change_ref);
    RETURN to_jsonb(policy)-'tokens'-'updated_at';
END $$;
REVOKE ALL ON FUNCTION harniqo.change_organization_admission(uuid,text,integer,text,integer,integer) FROM PUBLIC;

-- Keep an API replica using an old or private configuration from serving a
-- registered tenant without admission. Absent SaaS tenants fail closed too.
CREATE FUNCTION harniqo.organization_visible(org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,harniqo AS $$
    SELECT CASE WHEN current_setting('app.admission',true)='saas'
      THEN EXISTS(SELECT FROM harniqo.organization_admission WHERE organization_id=org AND state='active')
      ELSE NOT EXISTS(SELECT FROM harniqo.organization_admission WHERE organization_id=org)
    END AND org=nullif(current_setting('app.organization_id',true),'')::uuid
$$;
REVOKE ALL ON FUNCTION harniqo.organization_visible(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.organization_visible(uuid) TO harniqo_control;
CREATE POLICY organization_admission ON harniqo.external_identities AS RESTRICTIVE
    FOR SELECT TO harniqo_control USING (harniqo.organization_visible(organization_id));

-- Serialize only accepted debits within one organization. A depleted bucket
-- rejects without updating the row. Rechecks use the identity policy only.
CREATE FUNCTION harniqo.admit_request() RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,harniqo AS $$
DECLARE
    org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
    at_time timestamptz := clock_timestamp();
BEGIN
    IF current_setting('app.admission',true) IS DISTINCT FROM 'saas' OR org IS NULL THEN RETURN 'denied'; END IF;
    UPDATE harniqo.organization_admission
       SET tokens=least(burst,tokens+greatest(0,extract(epoch FROM at_time-updated_at))*requests_per_minute/60)-1,
           updated_at=greatest(at_time,updated_at)
     WHERE organization_id=org AND state='active'
       AND tokens+greatest(0,extract(epoch FROM at_time-updated_at))*requests_per_minute/60>=1;
    IF FOUND THEN RETURN 'allowed'; END IF;
    IF EXISTS(SELECT FROM harniqo.organization_admission WHERE organization_id=org AND state='active')
      THEN RETURN 'limited'; END IF;
    RETURN 'denied';
END $$;
REVOKE ALL ON FUNCTION harniqo.admit_request() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.admit_request() TO harniqo_control;

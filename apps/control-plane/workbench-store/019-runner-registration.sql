-- A registration binds an operator-selected target/pool to a single Runner identity.
-- Only a digest of the bootstrap capability and the public leaf are persisted.
CREATE TABLE harniqo.runner_registrations (
    runner_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL, project_id uuid NOT NULL, execution_target_id uuid NOT NULL,
    pool_id uuid NOT NULL, platform_epoch uuid NOT NULL,
    max_capacity integer NOT NULL CHECK (max_capacity BETWEEN 1 AND 128),
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    token_expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '5 minutes'),
    revoked_at timestamptz,
    fingerprint text UNIQUE CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    certificate_pem text, certificate_expires_at timestamptz,
    last_request uuid, last_csr_hash text, rotation_proof text, rotation_proof_expires_at timestamptz,
    build_id text, policy_hash text,
    capacity integer NOT NULL DEFAULT 0 CHECK (capacity BETWEEN 0 AND max_capacity),
    heartbeat_until timestamptz,
    FOREIGN KEY (organization_id, project_id) REFERENCES harniqo.workbench_project_budgets,
    CHECK ((fingerprint IS NULL) = (certificate_pem IS NULL)
       AND (fingerprint IS NULL) = (certificate_expires_at IS NULL)
       AND (fingerprint IS NULL) = (last_request IS NULL) AND (fingerprint IS NULL) = (last_csr_hash IS NULL)),
    CHECK ((rotation_proof IS NULL) = (rotation_proof_expires_at IS NULL)),
    CHECK ((build_id IS NULL) = (policy_hash IS NULL))
);
CREATE UNIQUE INDEX runner_rotation_proof ON harniqo.runner_registrations(rotation_proof) WHERE rotation_proof IS NOT NULL;
CREATE INDEX runner_scope_live ON harniqo.runner_registrations(organization_id,project_id,execution_target_id,pool_id,platform_epoch)
    WHERE revoked_at IS NULL AND heartbeat_until IS NOT NULL;
REVOKE ALL ON harniqo.runner_registrations FROM PUBLIC, harniqo_runner_api, harniqo_runner_operator;

-- Both calls are made on one transaction: lock and check proof, sign outside the DB,
-- then recheck expiry and atomically install the new public leaf before the HTTP reply.
CREATE FUNCTION harniqo.runner_credential(
    operation text, proof text, epoch uuid, request_key uuid, csr_hash text,
    new_fingerprint text, new_pem text, new_expiry timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r harniqo.runner_registrations%ROWTYPE; replay boolean;
BEGIN
    IF operation IS NULL OR operation NOT IN ('enroll','rotate') OR proof IS NULL OR proof !~ '^[0-9a-f]{64}$'
       OR request_key IS NULL OR csr_hash IS NULL OR csr_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'runner_unauthorized' USING ERRCODE='28000';
    END IF;
    IF operation='enroll' THEN
        SELECT * INTO r FROM harniqo.runner_registrations
          WHERE token_hash=proof AND platform_epoch=epoch AND revoked_at IS NULL FOR UPDATE;
        IF NOT FOUND OR r.token_expires_at<=clock_timestamp() THEN
            RAISE EXCEPTION 'runner_unauthorized' USING ERRCODE='28000';
        END IF;
        replay:=r.fingerprint IS NOT NULL;
        IF replay AND r.rotation_proof IS NOT NULL THEN RAISE EXCEPTION 'runner_unauthorized' USING ERRCODE='28000'; END IF;
    ELSE
        SELECT * INTO r FROM harniqo.runner_registrations
          WHERE (fingerprint=proof OR rotation_proof=proof) AND platform_epoch=epoch AND revoked_at IS NULL FOR UPDATE;
        IF NOT FOUND OR r.certificate_expires_at<=clock_timestamp() THEN
            RAISE EXCEPTION 'runner_unauthorized' USING ERRCODE='28000';
        END IF;
        replay:=r.rotation_proof IS NOT DISTINCT FROM proof;
        IF (replay AND r.rotation_proof_expires_at<=clock_timestamp()) OR (NOT replay AND r.last_request=request_key) THEN
            RAISE EXCEPTION 'runner_unauthorized' USING ERRCODE='28000';
        END IF;
    END IF;
    IF replay THEN
        IF r.last_request<>request_key OR r.last_csr_hash<>csr_hash OR r.certificate_expires_at<=clock_timestamp() THEN
            RAISE EXCEPTION 'runner_unauthorized' USING ERRCODE='28000';
        END IF;
    ELSIF new_pem IS NULL AND new_fingerprint IS NULL AND new_expiry IS NULL THEN
        RETURN jsonb_build_object('runner_id',r.runner_id);
    ELSE
        IF new_fingerprint IS NULL OR new_fingerprint !~ '^[0-9a-f]{64}$' OR new_fingerprint=r.fingerprint
          OR new_pem IS NULL OR octet_length(new_pem) NOT BETWEEN 1 AND 16384
          OR new_expiry IS NULL OR NOT isfinite(new_expiry) OR new_expiry<=clock_timestamp()
          OR new_expiry>clock_timestamp()+interval '24 hours 1 minute' THEN
            RAISE EXCEPTION 'invalid_runner_leaf' USING ERRCODE='22023';
        END IF;
        UPDATE harniqo.runner_registrations SET rotation_proof=fingerprint,rotation_proof_expires_at=certificate_expires_at,
          fingerprint=new_fingerprint,certificate_pem=new_pem,certificate_expires_at=new_expiry,
          last_request=request_key,last_csr_hash=csr_hash,build_id=NULL,policy_hash=NULL,capacity=0,heartbeat_until=NULL
          WHERE runner_id=r.runner_id RETURNING * INTO r;
    END IF;
    RETURN jsonb_build_object('runner_id',r.runner_id,'certificate_pem',r.certificate_pem,'expires_at',r.certificate_expires_at);
END $$;

-- All operational mutations and dispatch use the same row lock as credential rotation/revocation.
CREATE FUNCTION harniqo.lock_runner_certificate(fp text, epoch uuid) RETURNS harniqo.runner_registrations
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r harniqo.runner_registrations%ROWTYPE;
BEGIN
    SELECT * INTO r FROM harniqo.runner_registrations WHERE fingerprint=fp AND platform_epoch=epoch FOR UPDATE;
    IF NOT FOUND OR r.revoked_at IS NOT NULL OR r.certificate_expires_at<=clock_timestamp() THEN
        RAISE EXCEPTION 'runner_unauthorized' USING ERRCODE='28000';
    END IF;
    RETURN r;
END $$;

CREATE FUNCTION harniqo.runner_handshake(fp text, epoch uuid, build text, policy text, compatible boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r harniqo.runner_registrations%ROWTYPE;
BEGIN
    r:=harniqo.lock_runner_certificate(fp,epoch);
    IF compatible IS NULL OR build IS NULL OR build !~ '^[A-Za-z0-9._-]{1,80}$'
       OR policy IS NULL OR policy !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid_handshake' USING ERRCODE='22023'; END IF;
    -- An identical handshake can be retried without suppressing an existing live heartbeat.
    IF compatible AND r.build_id=build AND r.policy_hash=policy THEN RETURN; END IF;
    UPDATE harniqo.runner_registrations SET build_id=CASE WHEN compatible THEN build END,
      policy_hash=CASE WHEN compatible THEN policy END,capacity=0,heartbeat_until=NULL WHERE runner_id=r.runner_id;
END $$;

CREATE FUNCTION harniqo.runner_heartbeat(fp text, epoch uuid, build text, policy text, slots integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r harniqo.runner_registrations%ROWTYPE;
BEGIN
    r:=harniqo.lock_runner_certificate(fp,epoch);
    IF build IS NULL OR policy IS NULL OR r.build_id IS DISTINCT FROM build OR r.policy_hash IS DISTINCT FROM policy THEN
        RAISE EXCEPTION 'runner_handshake_required' USING ERRCODE='55000';
    END IF;
    IF slots IS NULL OR slots NOT BETWEEN 0 AND r.max_capacity THEN RAISE EXCEPTION 'invalid_capacity' USING ERRCODE='22023'; END IF;
    UPDATE harniqo.runner_registrations SET capacity=slots,heartbeat_until=clock_timestamp()+interval '30 seconds'
      WHERE runner_id=r.runner_id;
END $$;

-- Dispatch calls this inside its own transaction, deriving placement solely from the registration.
CREATE FUNCTION harniqo.lock_runner(fp text, epoch uuid, build text, policy text) RETURNS harniqo.runner_registrations
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r harniqo.runner_registrations%ROWTYPE;
BEGIN
    r:=harniqo.lock_runner_certificate(fp,epoch);
    IF build IS NULL OR policy IS NULL OR r.build_id IS DISTINCT FROM build OR r.policy_hash IS DISTINCT FROM policy
        OR r.heartbeat_until IS NULL OR r.heartbeat_until<=clock_timestamp() THEN
        RAISE EXCEPTION 'runner_handshake_required' USING ERRCODE='55000';
    END IF;
    RETURN r;
END $$;

CREATE FUNCTION harniqo.available_runner_capacity(org uuid,proj uuid,target uuid,pool uuid,epoch uuid,policy text)
RETURNS TABLE(runner_id uuid,capacity integer) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT r.runner_id,r.capacity FROM harniqo.runner_registrations r
    WHERE (r.organization_id,r.project_id,r.execution_target_id,r.pool_id,r.platform_epoch,r.policy_hash)=(org,proj,target,pool,epoch,policy)
      AND r.revoked_at IS NULL AND r.heartbeat_until>statement_timestamp() AND r.certificate_expires_at>statement_timestamp()
      AND r.capacity>0
$$;

CREATE FUNCTION harniqo.revoke_runner(id uuid,org uuid,proj uuid,target uuid,pool uuid,epoch uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    UPDATE harniqo.runner_registrations SET revoked_at=coalesce(revoked_at,clock_timestamp()),
      build_id=NULL,policy_hash=NULL,capacity=0,heartbeat_until=NULL
      WHERE (runner_id,organization_id,project_id,execution_target_id,pool_id,platform_epoch)=(id,org,proj,target,pool,epoch);
    RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION harniqo.runner_credential(text,text,uuid,uuid,text,text,text,timestamptz),
    harniqo.lock_runner_certificate(text,uuid),harniqo.runner_handshake(text,uuid,text,text,boolean),
    harniqo.runner_heartbeat(text,uuid,text,text,integer),harniqo.lock_runner(text,uuid,text,text),
    harniqo.available_runner_capacity(uuid,uuid,uuid,uuid,uuid,text),harniqo.revoke_runner(uuid,uuid,uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA harniqo TO harniqo_runner_api,harniqo_runner_operator;
GRANT EXECUTE ON FUNCTION harniqo.runner_credential(text,text,uuid,uuid,text,text,text,timestamptz),
    harniqo.runner_handshake(text,uuid,text,text,boolean),harniqo.runner_heartbeat(text,uuid,text,text,integer) TO harniqo_runner_api;
GRANT EXECUTE ON FUNCTION harniqo.revoke_runner(uuid,uuid,uuid,uuid,uuid,uuid) TO harniqo_runner_operator;

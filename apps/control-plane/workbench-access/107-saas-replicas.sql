-- One lease per actual process. Concurrent builds on the same node remain visible.
CREATE TABLE harniqo_deploy.saas_replicas (
  instance_id uuid PRIMARY KEY,
  component text NOT NULL CHECK(component IN ('api','runner','dispatch')),
  node_name text NOT NULL CHECK(node_name ~ '^[a-z0-9][a-z0-9-]{0,47}$'),
  release_sha256 text NOT NULL CHECK(release_sha256 ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL
);
REVOKE ALL ON harniqo_deploy.saas_replicas FROM PUBLIC,harniqo_runner_api,harniqo_control;

CREATE FUNCTION harniqo_deploy.report_replica(org uuid,platform uuid,epoch uuid,instance uuid,
  kind text,host_name text,manifest text,running boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT ((kind IN ('api','dispatch') AND session_user='harniqo_control') OR
          (kind='runner' AND session_user='harniqo_runner_api'))
     OR NOT EXISTS (SELECT FROM harniqo.saas_site WHERE
        (organization_id,platform_id,platform_epoch)=(org,platform,epoch)) THEN
    RAISE EXCEPTION 'wrong_saas_replica' USING ERRCODE='42501';
  END IF;
  DELETE FROM harniqo_deploy.saas_replicas WHERE expires_at<=statement_timestamp();
  IF running THEN
    INSERT INTO harniqo_deploy.saas_replicas AS r
      VALUES(instance,kind,host_name,manifest,clock_timestamp()+interval '15 seconds')
      ON CONFLICT(instance_id) DO UPDATE SET expires_at=excluded.expires_at
      WHERE (r.component,r.node_name,r.release_sha256)=(kind,host_name,manifest);
    IF NOT FOUND THEN RAISE EXCEPTION 'replica_changed'; END IF;
  ELSE
    DELETE FROM harniqo_deploy.saas_replicas
      WHERE (instance_id,component,node_name,release_sha256)=(instance,kind,host_name,manifest);
  END IF;
END $$;
REVOKE ALL ON FUNCTION harniqo_deploy.report_replica(uuid,uuid,uuid,uuid,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo_deploy.report_replica(uuid,uuid,uuid,uuid,text,text,text,boolean)
  TO harniqo_control,harniqo_runner_api;

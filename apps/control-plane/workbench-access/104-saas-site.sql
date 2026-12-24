-- Optional dedicated database for one SaaS organization. Private installs
-- leave the singleton empty and run the existing embedded dispatch loops.
CREATE TABLE harniqo.saas_site (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  organization_id uuid NOT NULL REFERENCES harniqo.organization_admission,
  platform_id uuid NOT NULL,
  platform_epoch uuid NOT NULL
);
CREATE TABLE harniqo.dispatch_workers (
  process_id uuid PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
REVOKE ALL ON harniqo.saas_site,harniqo.dispatch_workers FROM PUBLIC;
GRANT SELECT ON harniqo.saas_site TO harniqo_control,harniqo_runner_api;
GRANT SELECT ON harniqo.dispatch_workers TO harniqo_control;

-- Binding is an explicit initial provisioning action by the migration owner.
-- All existing rows are validated by PostgreSQL, even in FORCE RLS tables.
-- Keep both unscoped queue selectors and Runner identities inside this site.
CREATE FUNCTION harniqo.bind_saas_site(org uuid, platform uuid, epoch uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE t text;
BEGIN
  LOCK TABLE harniqo.saas_site IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT FROM harniqo.saas_site) THEN
    IF EXISTS (SELECT FROM harniqo.saas_site WHERE
       (organization_id,platform_id,platform_epoch)=(org,platform,epoch)) THEN RETURN; END IF;
    RAISE EXCEPTION 'site_already_bound';
  END IF;
  IF NOT EXISTS (SELECT FROM harniqo.organization_admission
    WHERE organization_id=org AND state='pending' FOR UPDATE) THEN
    RAISE EXCEPTION 'pending_organization_required';
  END IF;
  FOREACH t IN ARRAY ARRAY['organization_admission','external_identities','project_memberships',
    'workbench_organization_budgets','runner_registrations','comparison_jobs','trial_jobs']
  LOOP
    EXECUTE format('ALTER TABLE harniqo.%I ADD CONSTRAINT saas_organization CHECK (organization_id=%L::uuid)',t,org);
  END LOOP;
  INSERT INTO harniqo.saas_site(organization_id,platform_id,platform_epoch) VALUES(org,platform,epoch);
END $$;
REVOKE ALL ON FUNCTION harniqo.bind_saas_site(uuid,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION harniqo.dispatch_heartbeat(org uuid, platform uuid, epoch uuid, instance uuid, running boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM harniqo.saas_site WHERE
      (organization_id,platform_id,platform_epoch)=(org,platform,epoch)) THEN RETURN false; END IF;
  DELETE FROM harniqo.dispatch_workers WHERE expires_at<=statement_timestamp();
  IF running THEN
    INSERT INTO harniqo.dispatch_workers VALUES(instance,clock_timestamp()+interval '15 seconds')
      ON CONFLICT (process_id) DO UPDATE SET expires_at=excluded.expires_at;
  ELSE
    DELETE FROM harniqo.dispatch_workers WHERE process_id=instance;
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION harniqo.dispatch_heartbeat(uuid,uuid,uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.dispatch_heartbeat(uuid,uuid,uuid,uuid,boolean) TO harniqo_control;

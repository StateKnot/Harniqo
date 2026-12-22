-- A deployment operator names the first owner. Installing this migration alone
-- grants nobody extra permissions. The runtime only sees scoped functions.
CREATE TABLE harniqo.teams (
  organization_id uuid PRIMARY KEY REFERENCES harniqo.workbench_organization_budgets,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 128),
  issuer text COLLATE "C" NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0)
);
CREATE TABLE harniqo.team_members (
  organization_id uuid NOT NULL REFERENCES harniqo.teams,
  principal_id uuid NOT NULL,
  authority text NOT NULL CHECK(authority IN ('owner','admin','member')),
  PRIMARY KEY(organization_id,principal_id)
);
CREATE UNIQUE INDEX team_owner ON harniqo.team_members(organization_id) WHERE authority='owner';
CREATE TABLE harniqo.team_projects (
  organization_id uuid NOT NULL REFERENCES harniqo.teams,
  project_id uuid NOT NULL, name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 128),
  PRIMARY KEY(organization_id,project_id),
  FOREIGN KEY(organization_id,project_id) REFERENCES harniqo.workbench_project_budgets
);
-- Preserve exact direct grants during temporary administrator inheritance.
CREATE TABLE harniqo.team_initial_access AS SELECT organization_id,project_id,principal_id,can_read,can_submit
  FROM harniqo.project_memberships WITH NO DATA;
ALTER TABLE harniqo.team_initial_access ADD PRIMARY KEY(organization_id,project_id,principal_id);
REVOKE ALL ON harniqo.team_initial_access FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;
CREATE TABLE harniqo.team_inherited (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  can_read boolean NOT NULL, can_submit boolean NOT NULL, can_manage_deployments boolean NOT NULL, can_approve boolean NOT NULL,
  PRIMARY KEY(organization_id,project_id,principal_id),
  FOREIGN KEY(organization_id,principal_id) REFERENCES harniqo.team_members
);
CREATE TABLE harniqo.team_invitations (
  organization_id uuid NOT NULL REFERENCES harniqo.teams,
  id uuid NOT NULL DEFAULT gen_random_uuid(), sender uuid NOT NULL, recipient uuid NOT NULL,
  project_id uuid, roles text[] NOT NULL CHECK(cardinality(roles) BETWEEN 1 AND 4),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '7 days'),
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','revoked')),
  PRIMARY KEY(organization_id,id),
  FOREIGN KEY(organization_id,project_id) REFERENCES harniqo.team_projects
);
CREATE UNIQUE INDEX team_pending ON harniqo.team_invitations(organization_id,recipient,project_id)
  NULLS NOT DISTINCT WHERE state='pending';
CREATE TABLE harniqo.team_history (
  organization_id uuid NOT NULL REFERENCES harniqo.teams, revision integer NOT NULL,
  actor uuid NOT NULL, request_key text NOT NULL CHECK(length(request_key) BETWEEN 1 AND 128),
  command_hash bytea, action text NOT NULL, target uuid, project_id uuid, roles text[], invitation_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,revision), UNIQUE(organization_id,actor,request_key)
);
CREATE TRIGGER immutable_team_history BEFORE UPDATE OR DELETE ON harniqo.team_history
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
REVOKE ALL ON harniqo.teams,harniqo.team_members,harniqo.team_projects,harniqo.team_inherited,
  harniqo.team_invitations,harniqo.team_history FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;

CREATE FUNCTION harniqo.team_roles(m harniqo.project_memberships) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN NOT coalesce(m.can_read,false) THEN '{}'::text[]
    WHEN m.can_manage_deployments AND m.can_submit AND m.can_approve THEN ARRAY['maintainer']
    ELSE array_remove(ARRAY[CASE WHEN m.can_submit THEN 'operator' END,
      CASE WHEN m.can_approve THEN 'approver' END,CASE WHEN m.can_manage_deployments THEN 'deployment_manager' END,
      CASE WHEN NOT (m.can_submit OR m.can_approve OR m.can_manage_deployments) THEN 'viewer' END],NULL) END
$$;

-- Keep the existing RLS predicates, command authorization and approval-grant
-- rotation authoritative, including for sessions created before this migration.
CREATE FUNCTION harniqo.team_apply(org uuid,pid uuid,who uuid,rights text[]) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE manager boolean:='maintainer'=ANY(rights);
BEGIN
  INSERT INTO harniqo.project_memberships(organization_id,project_id,principal_id,can_read,can_submit,can_manage_deployments,can_approve)
    VALUES(org,pid,who,cardinality(rights)>0,manager OR 'operator'=ANY(rights),
      manager OR 'deployment_manager'=ANY(rights),manager OR 'approver'=ANY(rights))
    ON CONFLICT(organization_id,project_id,principal_id) DO UPDATE SET
      can_read=excluded.can_read,can_submit=excluded.can_submit,
      can_manage_deployments=excluded.can_manage_deployments,can_approve=excluded.can_approve;
  PERFORM harniqo.change_retention_grant(org,pid,who,manager,gen_random_uuid());
  IF NOT manager THEN
    UPDATE harniqo.team_invitations SET state='revoked'
      WHERE organization_id=org AND project_id=pid AND sender=who AND state='pending';
  END IF;
  IF NOT (manager OR 'operator'=ANY(rights)) THEN
    UPDATE harniqo.mcp_member_grants SET revoked_at=clock_timestamp()
      WHERE organization_id=org AND project_id=pid AND principal_id=who AND revoked_at IS NULL;
  END IF;
END $$;

CREATE FUNCTION harniqo.team_authority(org uuid,who uuid,next_role text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE pid uuid; prior text; rights text[]; elevate boolean:=next_role IN ('owner','admin');
BEGIN
  SELECT authority INTO prior FROM harniqo.team_members WHERE organization_id=org AND principal_id=who;
  IF next_role<>'removed' THEN
    INSERT INTO harniqo.team_members VALUES(org,who,next_role)
      ON CONFLICT(organization_id,principal_id) DO UPDATE SET authority=excluded.authority;
  END IF;
  -- Switching between owner and admin changes no project grant.
  IF elevate AND prior IN ('owner','admin') THEN RETURN; END IF;
  IF elevate THEN
    INSERT INTO harniqo.team_inherited
      SELECT organization_id,project_id,principal_id,can_read,can_submit,can_manage_deployments,can_approve
        FROM harniqo.project_memberships WHERE organization_id=org AND principal_id=who AND can_read;
  END IF;
  IF elevate OR prior IN ('owner','admin') OR next_role='removed' THEN
    PERFORM harniqo.change_budget_grant(org,who,elevate,gen_random_uuid());
    PERFORM harniqo.change_retention_grant(org,NULL,who,elevate,gen_random_uuid());
    FOR pid IN SELECT project_id FROM harniqo.team_projects WHERE organization_id=org
      UNION SELECT project_id FROM harniqo.project_memberships WHERE organization_id=org AND principal_id=who
    LOOP
      rights:='{}';
      IF elevate THEN rights:=ARRAY['maintainer'];
      ELSIF next_role='member' THEN
        SELECT array_remove(ARRAY['viewer',CASE WHEN can_submit THEN 'operator' END,
          CASE WHEN can_manage_deployments THEN 'deployment_manager' END,CASE WHEN can_approve THEN 'approver' END],NULL)
          INTO rights FROM harniqo.team_inherited WHERE organization_id=org AND principal_id=who AND project_id=pid;
        IF rights @> ARRAY['operator','approver','deployment_manager'] THEN rights:=ARRAY['maintainer']; END IF;
      END IF;
      IF elevate OR EXISTS(SELECT FROM harniqo.project_memberships
          WHERE organization_id=org AND project_id=pid AND principal_id=who) THEN
        PERFORM harniqo.team_apply(org,pid,who,coalesce(rights,'{}'));
      END IF;
    END LOOP;
    IF NOT elevate THEN DELETE FROM harniqo.team_inherited WHERE organization_id=org AND principal_id=who; END IF;
  END IF;
  IF next_role='removed' THEN DELETE FROM harniqo.team_members WHERE organization_id=org AND principal_id=who; END IF;
  UPDATE harniqo.team_invitations SET state='revoked'
    WHERE organization_id=org AND (recipient=who OR sender=who) AND state='pending';
END $$;

CREATE FUNCTION harniqo.initialize_team(org uuid,first_owner uuid,title text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE source text;
BEGIN
  SELECT issuer INTO STRICT source FROM harniqo.external_identities
    WHERE organization_id=org AND principal_id=first_owner AND enabled FOR SHARE;
  INSERT INTO harniqo.teams(organization_id,name,issuer) VALUES(org,btrim(title),source);
  INSERT INTO harniqo.team_initial_access SELECT organization_id,project_id,principal_id,can_read,can_submit
    FROM harniqo.project_memberships WHERE organization_id=org;
  INSERT INTO harniqo.team_projects SELECT org,project_id,project_id::text
    FROM harniqo.workbench_project_budgets WHERE organization_id=org;
  INSERT INTO harniqo.team_members SELECT DISTINCT org,principal_id,'member'
    FROM harniqo.external_identities WHERE organization_id=org AND enabled;
  PERFORM harniqo.team_authority(org,first_owner,'owner');
  INSERT INTO harniqo.team_history(organization_id,revision,actor,request_key,action,target)
    VALUES(org,1,first_owner,'bootstrap','initialize',first_owner);
END $$;

CREATE FUNCTION harniqo.team_can_manage(org uuid,pid uuid,who uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT FROM harniqo.team_members t WHERE t.organization_id=org AND t.principal_id=who
    AND EXISTS(SELECT FROM harniqo.external_identities e WHERE e.organization_id=org AND e.principal_id=who AND e.enabled)
    AND (t.authority IN ('owner','admin') OR (pid IS NOT NULL AND EXISTS(
      SELECT FROM harniqo.project_memberships m WHERE m.organization_id=org AND m.project_id=pid
        AND m.principal_id=who AND m.can_read AND m.can_manage_deployments AND m.can_submit AND m.can_approve))))
$$;

CREATE FUNCTION harniqo.read_team(section text,pid uuid,pos uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; actor uuid:=current_setting('app.principal_id')::uuid;
  my_role text; team harniqo.teams; entries jsonb; more uuid;
BEGIN
  SELECT * INTO team FROM harniqo.teams WHERE organization_id=org;
  IF NOT FOUND OR NOT EXISTS(SELECT FROM harniqo.external_identities
    WHERE organization_id=org AND principal_id=actor AND enabled) THEN RAISE EXCEPTION 'team_denied' USING ERRCODE='HQ403'; END IF;
  SELECT authority INTO my_role FROM harniqo.team_members WHERE organization_id=org AND principal_id=actor;
  IF section='members' AND (NOT harniqo.team_can_manage(org,pid,actor) OR
    (pid IS NOT NULL AND NOT EXISTS(SELECT FROM harniqo.team_projects WHERE organization_id=org AND project_id=pid))) THEN
    RAISE EXCEPTION 'team_denied' USING ERRCODE='HQ403';
  END IF;
  WITH items AS (
    SELECT p.project_id AS id,jsonb_build_object('id',p.project_id,'name',p.name,
      'roles',harniqo.team_roles(m),'manage',harniqo.team_can_manage(org,p.project_id,actor)) AS entry
    FROM harniqo.team_projects p JOIN harniqo.project_memberships m USING(organization_id,project_id)
    WHERE section='projects' AND my_role IS NOT NULL AND p.organization_id=org AND m.principal_id=actor AND m.can_read
    UNION ALL
    SELECT t.principal_id,jsonb_build_object('id',t.principal_id,'authority',t.authority,'roles',harniqo.team_roles(m))
    FROM harniqo.team_members t LEFT JOIN harniqo.project_memberships m
      ON m.organization_id=org AND m.project_id=pid AND m.principal_id=t.principal_id
    WHERE section='members' AND t.organization_id=org
    UNION ALL
    SELECT i.id,jsonb_build_object('id',i.id,'sender',i.sender,'recipient',i.recipient,'project_id',i.project_id,
      'name',coalesce(p.name,team.name),'roles',i.roles,'expires_at',floor(extract(epoch FROM i.expires_at))::bigint)
    FROM harniqo.team_invitations i LEFT JOIN harniqo.team_projects p USING(organization_id,project_id)
    WHERE section='invitations' AND i.organization_id=org AND i.state='pending' AND i.expires_at>statement_timestamp()
      AND (i.recipient=actor OR (harniqo.team_can_manage(org,i.project_id,actor)
        AND (i.roles<>ARRAY['admin'] OR my_role='owner')))
  ), page AS (SELECT * FROM items WHERE pos IS NULL OR id>pos ORDER BY id LIMIT 41)
  SELECT coalesce(jsonb_agg(entry ORDER BY id) FILTER(WHERE n<=40),'[]'),
    CASE WHEN count(*)>40 THEN (array_agg(id ORDER BY id))[40] END INTO entries,more
    FROM (SELECT *,row_number() OVER(ORDER BY id) n FROM page) q;
  RETURN jsonb_build_object('organization_id',org,'name',team.name,'principal_id',actor,
    'authority',coalesce(my_role,'guest'),'revision',team.revision,'section',section,'project_id',pid,
    'items',entries,'next',more);
END $$;

CREATE FUNCTION harniqo.change_team(request text,body jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
<<team_command>>
DECLARE org uuid:=current_setting('app.organization_id')::uuid; actor uuid:=current_setting('app.principal_id')::uuid;
  me text; team harniqo.teams; act text:=body->>'action'; pid uuid:=(body->>'project_id')::uuid;
  who uuid:=(body->>'principal_id')::uuid; inv uuid:=(body->>'invitation_id')::uuid;
  rights text[]:=ARRAY(SELECT jsonb_array_elements_text(body->'roles')); invite harniqo.team_invitations;
  target_role text; admin_id uuid; title text; previous harniqo.team_history;
BEGIN
  SELECT * INTO team FROM harniqo.teams WHERE organization_id=org FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS(SELECT FROM harniqo.external_identities WHERE organization_id=org
    AND principal_id=actor AND enabled FOR SHARE) THEN RAISE EXCEPTION 'team_denied' USING ERRCODE='HQ403'; END IF;
  SELECT authority INTO me FROM harniqo.team_members WHERE organization_id=org AND principal_id=actor;
  SELECT * INTO previous FROM harniqo.team_history h WHERE organization_id=org AND h.actor=team_command.actor AND request_key=request;
  IF FOUND THEN
    IF previous.command_hash IS DISTINCT FROM sha256(convert_to(body::text,'UTF8')) OR act='accept' THEN
      RAISE EXCEPTION 'already_recorded' USING ERRCODE='HQ109';
    END IF;
    IF NOT harniqo.team_can_manage(org,previous.project_id,actor) OR
       (act='transfer' AND me<>'owner') THEN RAISE EXCEPTION 'team_denied' USING ERRCODE='HQ403'; END IF;
    IF team.revision<>previous.revision THEN RAISE EXCEPTION 'team_changed' USING ERRCODE='HQ062'; END IF;
    RETURN jsonb_build_object('revision',previous.revision,'project_id',previous.project_id,'invitation_id',previous.invitation_id);
  END IF;
  IF (body->>'revision')::integer IS DISTINCT FROM team.revision THEN
    RAISE EXCEPTION 'team_changed' USING ERRCODE='HQ062'; END IF;
  IF (act IN ('invite_project','set_project')) IS DISTINCT FROM (pid IS NOT NULL)
     OR (act IN ('accept','revoke')) IS DISTINCT FROM (inv IS NOT NULL)
     OR (act IN ('invite_project','set_project','set_org','transfer')) IS DISTINCT FROM (who IS NOT NULL)
     OR array_position(rights,NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid_action' USING ERRCODE='HQ400';
  END IF;
  IF act IN ('accept','revoke') THEN
    SELECT * INTO invite FROM harniqo.team_invitations WHERE organization_id=org AND id=inv
      AND state='pending' AND expires_at>clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'invitation_denied' USING ERRCODE='HQ403'; END IF;
    pid:=invite.project_id; who:=invite.recipient; rights:=invite.roles;
    IF act='accept' THEN
      IF who<>actor OR NOT harniqo.team_can_manage(org,pid,invite.sender) OR
        (rights=ARRAY['admin'] AND NOT EXISTS(SELECT FROM harniqo.team_members WHERE
          organization_id=org AND principal_id=invite.sender AND authority='owner')) THEN
        RAISE EXCEPTION 'invitation_denied' USING ERRCODE='HQ403'; END IF;
      UPDATE harniqo.team_invitations SET state='accepted' WHERE organization_id=org AND id=inv;
      IF pid IS NULL AND me IS NULL THEN
        PERFORM harniqo.team_authority(org,who,rights[1]);
      ELSIF pid IS NOT NULL AND me='member' AND NOT EXISTS(SELECT FROM harniqo.project_memberships
        WHERE organization_id=org AND project_id=pid AND principal_id=who AND can_read) THEN
        PERFORM harniqo.team_apply(org,pid,who,rights);
      ELSE RAISE EXCEPTION 'invitation_denied' USING ERRCODE='HQ403'; END IF;
    ELSE
      IF NOT harniqo.team_can_manage(org,pid,actor) OR (rights=ARRAY['admin'] AND me<>'owner') THEN
        RAISE EXCEPTION 'invitation_denied' USING ERRCODE='HQ403'; END IF;
      UPDATE harniqo.team_invitations SET state='revoked' WHERE organization_id=org AND id=inv;
    END IF;
  ELSIF act IN ('invite_project','set_project') THEN
    IF pid IS NULL OR NOT harniqo.team_can_manage(org,pid,actor) OR NOT EXISTS(
        SELECT FROM harniqo.team_projects WHERE organization_id=org AND project_id=pid)
      OR NOT EXISTS(SELECT FROM harniqo.team_members WHERE organization_id=org AND principal_id=who AND authority='member')
      OR NOT EXISTS(SELECT FROM harniqo.external_identities WHERE organization_id=org AND principal_id=who AND enabled)
      OR NOT rights <@ ARRAY['viewer','operator','approver','maintainer'] THEN
      RAISE EXCEPTION 'project_denied' USING ERRCODE='HQ403'; END IF;
    IF act='set_project' THEN
      IF NOT EXISTS(SELECT FROM harniqo.project_memberships WHERE organization_id=org AND project_id=pid
        AND principal_id=who AND can_read FOR UPDATE) THEN RAISE EXCEPTION 'member_required' USING ERRCODE='HQ403'; END IF;
      PERFORM harniqo.team_apply(org,pid,who,rights);
    ELSIF cardinality(rights)=0 OR EXISTS(SELECT FROM harniqo.project_memberships WHERE organization_id=org
      AND project_id=pid AND principal_id=who AND can_read) THEN RAISE EXCEPTION 'invalid_target' USING ERRCODE='HQ403'; END IF;
  ELSE
    IF NOT harniqo.team_can_manage(org,NULL,actor) THEN RAISE EXCEPTION 'team_denied' USING ERRCODE='HQ403'; END IF;
    IF act='create_project' THEN
      title:=btrim(body->>'name'); pid:=gen_random_uuid();
      IF title IS NULL OR length(title) NOT BETWEEN 1 AND 128 OR NOT EXISTS(
        SELECT FROM harniqo.workbench_organization_budgets WHERE organization_id=org
        AND (body->>'run_limit')::int BETWEEN 1 AND run_limit
        AND (body->>'concurrent_limit')::int BETWEEN 1 AND least(concurrent_limit,(body->>'run_limit')::int) FOR SHARE)
        THEN RAISE EXCEPTION 'invalid_limit' USING ERRCODE='HQ400'; END IF;
      INSERT INTO harniqo.workbench_project_budgets(organization_id,project_id,budget_policy_id,run_limit,concurrent_limit)
        VALUES(org,pid,gen_random_uuid(),(body->>'run_limit')::int,(body->>'concurrent_limit')::int);
      INSERT INTO harniqo.team_projects VALUES(org,pid,title);
      FOR admin_id IN SELECT principal_id FROM harniqo.team_members WHERE organization_id=org AND authority IN ('owner','admin') LOOP
        PERFORM harniqo.team_apply(org,pid,admin_id,ARRAY['maintainer']);
      END LOOP;
    ELSIF act='invite_org' THEN
      IF NOT (rights=ARRAY['member'] OR (rights=ARRAY['admin'] AND me='owner')) THEN
        RAISE EXCEPTION 'role_denied' USING ERRCODE='HQ403'; END IF;
      INSERT INTO harniqo.external_identities(issuer,subject,organization_id,principal_id)
        VALUES(team.issuer,body->>'subject',org,gen_random_uuid()) ON CONFLICT DO NOTHING;
      SELECT principal_id INTO who FROM harniqo.external_identities WHERE issuer=team.issuer
        AND subject=body->>'subject' AND organization_id=org AND enabled FOR SHARE;
      IF who IS NULL OR EXISTS(SELECT FROM harniqo.team_members WHERE organization_id=org AND principal_id=who) THEN
        RAISE EXCEPTION 'identity_unavailable' USING ERRCODE='HQ403'; END IF;
    ELSIF act IN ('set_org','transfer') THEN
      SELECT authority INTO target_role FROM harniqo.team_members WHERE organization_id=org AND principal_id=who;
      IF target_role IS NULL OR target_role='owner' OR who=actor OR
          (NOT (act='set_org' AND rights=ARRAY['removed']) AND NOT EXISTS(SELECT FROM harniqo.external_identities
          WHERE organization_id=org AND principal_id=who AND enabled FOR SHARE)) THEN
        RAISE EXCEPTION 'role_denied' USING ERRCODE='HQ403'; END IF;
      IF act='transfer' AND me='owner' THEN
        PERFORM harniqo.team_authority(org,actor,'admin');
        PERFORM harniqo.team_authority(org,who,'owner');
        UPDATE harniqo.team_invitations SET state='revoked' WHERE organization_id=org
          AND sender=actor AND roles=ARRAY['admin'] AND state='pending';
      ELSIF act='set_org' AND (rights=ARRAY['removed'] OR rights=ARRAY['member'] OR rights=ARRAY['admin'])
        AND (me='owner' OR (target_role='member' AND rights=ARRAY['removed'])) THEN
        PERFORM harniqo.team_authority(org,who,rights[1]);
      ELSE RAISE EXCEPTION 'role_denied' USING ERRCODE='HQ403'; END IF;
    ELSE RAISE EXCEPTION 'invalid_action' USING ERRCODE='HQ400'; END IF;
  END IF;
  IF act IN ('invite_org','invite_project') THEN
    UPDATE harniqo.team_invitations SET state='revoked' WHERE organization_id=org AND recipient=who
      AND project_id IS NOT DISTINCT FROM pid AND state='pending' AND expires_at<=clock_timestamp();
    BEGIN
      INSERT INTO harniqo.team_invitations(organization_id,sender,recipient,project_id,roles)
        VALUES(org,actor,who,pid,rights) RETURNING id INTO inv;
    EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'pending_invitation' USING ERRCODE='HQ062'; END;
  END IF;
  UPDATE harniqo.teams SET revision=revision+1 WHERE organization_id=org RETURNING revision INTO team.revision;
  INSERT INTO harniqo.team_history(organization_id,revision,actor,request_key,command_hash,action,target,project_id,roles,invitation_id)
    VALUES(org,team.revision,actor,request,sha256(convert_to(body::text,'UTF8')),act,who,pid,rights,inv);
  RETURN jsonb_build_object('revision',team.revision,'project_id',pid,'invitation_id',inv);
END $$;

REVOKE ALL ON FUNCTION harniqo.team_roles(harniqo.project_memberships),harniqo.team_apply(uuid,uuid,uuid,text[]),
  harniqo.team_authority(uuid,uuid,text),harniqo.initialize_team(uuid,uuid,text),harniqo.team_can_manage(uuid,uuid,uuid),
  harniqo.read_team(text,uuid,uuid),harniqo.change_team(text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.read_team(text,uuid,uuid),harniqo.change_team(text,jsonb) TO harniqo_control;

-- Reuse the access module's existing verified-identity lookup for both new
-- requests and stream rechecks. Before explicit setup, retain the seed policy.
CREATE FUNCTION harniqo.team_login_allowed() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT FROM harniqo.external_identities e
    WHERE e.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND e.issuer=current_setting('app.oidc_issuer',true) AND e.subject=current_setting('app.oidc_subject',true)
      AND e.enabled AND (
        NOT EXISTS(SELECT FROM harniqo.teams t WHERE t.organization_id=e.organization_id)
        OR EXISTS(SELECT FROM harniqo.team_members m
          WHERE m.organization_id=e.organization_id AND m.principal_id=e.principal_id)
        OR EXISTS(SELECT FROM harniqo.team_invitations i
          WHERE i.organization_id=e.organization_id AND i.recipient=e.principal_id AND i.project_id IS NULL
            AND i.state='pending' AND i.expires_at>statement_timestamp())))
$$;
REVOKE ALL ON FUNCTION harniqo.team_login_allowed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.team_login_allowed() TO harniqo_control;
CREATE POLICY team_access ON harniqo.external_identities AS RESTRICTIVE
  FOR SELECT TO harniqo_control USING ((SELECT harniqo.team_login_allowed()));

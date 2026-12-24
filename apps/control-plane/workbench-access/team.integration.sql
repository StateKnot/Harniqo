-- Run in a fresh disposable database after all migrations as the non-superuser migration owner.
INSERT INTO harniqo.workbench_organization_budgets(organization_id,run_limit,concurrent_limit) VALUES
 ('00000000-0000-4000-8000-000000000001',100,5), ('00000000-0000-4000-8000-000000000002',100,5);
INSERT INTO harniqo.external_identities(issuer,subject,organization_id,principal_id)
 SELECT 'https://login.invalid','owner'||right(organization_id::text,1),organization_id,organization_id
 FROM harniqo.workbench_organization_budgets;
SELECT harniqo.initialize_team(organization_id,organization_id,'Lab') FROM harniqo.workbench_organization_budgets;
SET ROLE harniqo_control;
SET app.organization_id='00000000-0000-4000-8000-000000000001';
SET app.principal_id='00000000-0000-4000-8000-000000000001';
SELECT harniqo.change_team('project','{"revision":1,"action":"create_project","name":"Project A","run_limit":30,"concurrent_limit":2}');
SELECT harniqo.read_team('projects',NULL,NULL);

-- Do not depend on server privileges or table reads to operate the directory.
CREATE FUNCTION pg_temp.team_do(cmd jsonb) RETURNS jsonb LANGUAGE sql AS $$
  SELECT harniqo.change_team(gen_random_uuid()::text,cmd || jsonb_build_object('revision',
    harniqo.read_team('projects',NULL,NULL)->'revision'))
$$;
CREATE FUNCTION pg_temp.must_deny(cmd jsonb) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.team_do(cmd);
  RAISE EXCEPTION 'accepted forbidden command %',cmd->>'action';
EXCEPTION WHEN SQLSTATE 'HQ403' THEN RETURN;
END $$;
DO $$
DECLARE owner_id uuid:=current_setting('app.principal_id')::uuid;
  a uuid; b uuid; inv uuid; staff uuid; guest uuid; other uuid:='00000000-0000-4000-8000-000000000002';
  receipt jsonb;
BEGIN
  ASSERT harniqo.change_team('project','{"revision":1,"action":"create_project","name":"Project A","run_limit":30,"concurrent_limit":2}')->>'revision'='2';
  a:=(harniqo.read_team('projects',NULL,NULL)#>>'{items,0,id}')::uuid;
  BEGIN
    PERFORM harniqo.change_team('project','{"action":"create_project","revision":1}');
    RAISE EXCEPTION 'accepted duplicate';
  EXCEPTION WHEN SQLSTATE 'HQ109' THEN NULL; END;
  BEGIN
    PERFORM harniqo.change_team('stale','{"action":"create_project","revision":1}');
    RAISE EXCEPTION 'accepted stale';
  EXCEPTION WHEN SQLSTATE 'HQ062' THEN NULL; END;
  BEGIN
    PERFORM pg_temp.team_do('{"action":"create_project","name":"exceeds organization","run_limit":101,"concurrent_limit":1}');
    RAISE EXCEPTION 'accepted excess';
  EXCEPTION WHEN SQLSTATE 'HQ400' THEN NULL; END;
  PERFORM pg_temp.must_deny('{"action":"invite_org","subject":"owner2","roles":["member"]}');
  PERFORM pg_temp.must_deny(jsonb_build_object('action','set_org','roles',ARRAY['removed'],'principal_id',owner_id));
  receipt:=pg_temp.team_do('{"action":"invite_org","subject":"staff","roles":["member"]}');
  inv:=receipt->>'invitation_id';
  staff:=harniqo.read_team('invitations',NULL,NULL)#>>'{items,0,recipient}';
  PERFORM pg_temp.must_deny(jsonb_build_object('action','accept','invitation_id',inv));
  PERFORM set_config('app.organization_id',other::text,true);
  PERFORM set_config('app.principal_id',other::text,true);
  PERFORM pg_temp.must_deny(jsonb_build_object('action','accept','invitation_id',inv));
  PERFORM pg_temp.must_deny(jsonb_build_object('action','invite_project','project_id',a,'principal_id',staff,'roles',ARRAY['maintainer']));
  BEGIN
    PERFORM harniqo.read_team('members',a,NULL);
    RAISE EXCEPTION 'visible to other org';
  EXCEPTION WHEN SQLSTATE 'HQ403' THEN NULL; END;
  PERFORM set_config('app.organization_id',owner_id::text,true);
  PERFORM set_config('app.principal_id',staff::text,true);
  ASSERT harniqo.read_team('projects',NULL,NULL)->>'authority'='guest';
  PERFORM pg_temp.team_do(jsonb_build_object('action','accept','invitation_id',inv));
  PERFORM pg_temp.must_deny(jsonb_build_object('action','accept','invitation_id',inv));
  ASSERT harniqo.read_team('projects',NULL,NULL)->'items'='[]'::jsonb;
  PERFORM pg_temp.must_deny('{"action":"invite_org","subject":"x","roles":["admin"]}');
  PERFORM set_config('app.principal_id',owner_id::text,true);
  inv:=pg_temp.team_do(jsonb_build_object('action','invite_project','project_id',a,'principal_id',staff,
    'roles',ARRAY['operator','approver']))->>'invitation_id';
  PERFORM set_config('app.principal_id',staff::text,true);
  PERFORM pg_temp.team_do(jsonb_build_object('action','accept','invitation_id',inv));
  ASSERT EXISTS(SELECT FROM harniqo.project_memberships WHERE project_id=a AND can_submit AND can_approve AND NOT can_manage_deployments);
  PERFORM pg_temp.must_deny(jsonb_build_object('action','set_project','project_id',a,'principal_id',staff,'roles',ARRAY['maintainer']));
  PERFORM set_config('app.principal_id',owner_id::text,true);
  PERFORM pg_temp.team_do(jsonb_build_object('action','set_org','principal_id',staff,'roles',ARRAY['admin']));
  PERFORM set_config('app.principal_id',staff::text,true);
  PERFORM pg_temp.must_deny('{"action":"invite_org","subject":"x","roles":["admin"]}');
  PERFORM pg_temp.must_deny(jsonb_build_object('action','transfer','principal_id',staff));
  PERFORM pg_temp.must_deny(jsonb_build_object('action','set_org','principal_id',owner_id,'roles',ARRAY['member']));
  b:=pg_temp.team_do('{"action":"create_project","name":"Project B","run_limit":5,"concurrent_limit":1}')->>'project_id';
  ASSERT (SELECT count(*)=2 FROM harniqo.project_memberships WHERE can_manage_deployments);
  inv:=pg_temp.team_do('{"action":"invite_org","subject":"guest","roles":["member"]}')->>'invitation_id';
  guest:=harniqo.read_team('invitations',NULL,NULL)#>>'{items,0,recipient}';
  PERFORM set_config('app.principal_id',owner_id::text,true);
  PERFORM pg_temp.team_do(jsonb_build_object('action','set_org','principal_id',staff,'roles',ARRAY['member']));
  PERFORM set_config('app.principal_id',guest::text,true);
  PERFORM pg_temp.must_deny(jsonb_build_object('action','accept','invitation_id',inv));
  PERFORM set_config('app.principal_id',staff::text,true);
  ASSERT EXISTS(SELECT FROM harniqo.project_memberships WHERE project_id=a AND can_submit AND can_approve AND NOT can_manage_deployments);
  ASSERT NOT EXISTS(SELECT FROM harniqo.project_memberships WHERE project_id=b AND can_read);
  PERFORM set_config('app.principal_id',owner_id::text,true);
  PERFORM pg_temp.team_do(jsonb_build_object('action','set_project','project_id',a,'principal_id',staff,'roles',ARRAY['viewer']));
  PERFORM set_config('app.principal_id',staff::text,true);
  ASSERT EXISTS(SELECT FROM harniqo.project_memberships WHERE project_id=a AND can_read AND NOT can_approve AND NOT can_submit);
  PERFORM set_config('app.principal_id',owner_id::text,true);
  inv:=pg_temp.team_do('{"action":"invite_org","subject":"guest","roles":["member"]}')->>'invitation_id';
  PERFORM pg_temp.team_do(jsonb_build_object('action','revoke','invitation_id',inv));
  PERFORM set_config('app.principal_id',guest::text,true);
  PERFORM pg_temp.must_deny(jsonb_build_object('action','accept','invitation_id',inv));
  PERFORM set_config('app.principal_id',owner_id::text,true);
  PERFORM pg_temp.team_do(jsonb_build_object('action','transfer','principal_id',staff));
  ASSERT harniqo.read_team('projects',NULL,NULL)->>'authority'='admin';
  PERFORM set_config('app.principal_id',staff::text,true);
  ASSERT harniqo.read_team('projects',NULL,NULL)->>'authority'='owner';
  PERFORM pg_temp.team_do(jsonb_build_object('action','set_org','principal_id',owner_id,'roles',ARRAY['removed']));
  PERFORM set_config('app.principal_id',owner_id::text,true);
  ASSERT NOT EXISTS(SELECT FROM harniqo.project_memberships WHERE can_read OR can_submit OR can_approve OR can_manage_deployments);
  ASSERT harniqo.read_team('projects',NULL,NULL)->>'authority'='guest';
  PERFORM set_config('app.principal_id',staff::text,true);
  PERFORM pg_temp.team_do('{"action":"invite_org","subject":"expired","roles":["member"]}');
END $$;
SET ROLE migrator;
UPDATE harniqo.team_invitations SET expires_at=now()-interval '1 hour' WHERE state='pending';
SELECT recipient AS expired_user,id AS expired_invite FROM harniqo.team_invitations WHERE state='pending' \gset
DO $$ BEGIN
  ASSERT (SELECT count(*)=2 FROM harniqo.team_members WHERE authority='owner');
  ASSERT NOT EXISTS(SELECT FROM harniqo.budget_administrators WHERE principal_id='00000000-0000-4000-8000-000000000001' AND enabled);
  ASSERT NOT has_table_privilege('harniqo_control','harniqo.team_history','UPDATE');
  ASSERT NOT has_function_privilege('harniqo_control','harniqo.initialize_team(uuid,uuid,text)','EXECUTE');
END $$;
SET ROLE harniqo_control;
SET app.principal_id=:'expired_user';
SELECT pg_temp.must_deny(jsonb_build_object('action','accept','invitation_id',:'expired_invite'));
SELECT 'team integration passed';

-- The same RLS lookup is used for authenticated requests and active stream rechecks.
SET app.oidc_issuer='https://login.invalid';
SET app.oidc_subject='owner1';
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM harniqo.external_identities), 'removed owner still authenticates'; END $$;
SET app.oidc_subject='expired';
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM harniqo.external_identities), 'expired invite still authenticates'; END $$;
SET app.oidc_subject='staff';
DO $$ BEGIN ASSERT EXISTS(SELECT FROM harniqo.external_identities), 'current owner blocked'; END $$;
SELECT 'team identity recheck passed';

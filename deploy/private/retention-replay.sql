-- Runs on the isolated replacement volume only, after stop reconciliation,
-- in the same transaction as activation. Never run an expiration job here:
-- restore the effects of actual committed removals, not an old policy.
CREATE TEMP TABLE required_removals (
    kind text NOT NULL, org uuid NOT NULL, project uuid NOT NULL, actor uuid NOT NULL,
    resource uuid NOT NULL, floor_seq bigint NOT NULL,
    PRIMARY KEY(kind,org,project,actor,resource)
) ON COMMIT DROP;
INSERT INTO required_removals
  SELECT f.* FROM recovery_input, jsonb_populate_recordset(NULL::required_removals,data#>'{inventory,entries}') f;

DO $$
DECLARE doc jsonb; s harniqo_recovery.sites;
BEGIN
  SELECT data INTO STRICT doc FROM recovery_input;
  SELECT * INTO STRICT s FROM harniqo_recovery.sites ORDER BY generation DESC LIMIT 1;
  IF s.activated_at IS NOT NULL OR s.epoch IS DISTINCT FROM (doc->>'epoch')::uuid
    OR s.prior_epoch IS DISTINCT FROM (doc#>>'{inventory,epoch}')::uuid
    OR s.platform IS DISTINCT FROM (doc#>>'{inventory,platform}')::uuid
    OR doc#>>'{inventory,cluster}' IS DISTINCT FROM (SELECT system_identifier::text FROM pg_control_system())
    OR jsonb_typeof(doc#>'{inventory,entries}') IS DISTINCT FROM 'array'
    OR coalesce(doc#>>'{approval,sha256}','') !~ '^[0-9a-f]{64}$'
    OR coalesce(doc#>>'{approval,coverage}','') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'wrong removal inventory or approval';
  END IF;
  IF EXISTS(SELECT FROM removal_facts old LEFT JOIN required_removals wanted
      USING(kind,org,project,actor,resource)
      WHERE wanted.floor_seq IS NULL OR old.floor_seq>wanted.floor_seq) THEN
    RAISE EXCEPTION 'removal inventory regressed';
  END IF;
END $$;

-- Items created after the restored image are absent. Never reinterpret a
-- mismatched owner or report kind as an instruction to erase another scope.
CREATE TEMP TABLE pending_removals ON COMMIT DROP AS
  WITH targets AS (
    SELECT k.kind,r.organization_id org,r.project_id project,r.principal_id actor,r.id resource,r.last_seq
      FROM harniqo.runs r CROSS JOIN (VALUES('traces'),('history'),('audit')) k(kind)
    UNION ALL SELECT 'inputs',organization_id,project_id,principal_id,id,NULL FROM harniqo.workbench_uploads
    UNION ALL SELECT 'objects',organization_id,project_id,principal_id,id,NULL FROM harniqo.workbench_objects
    UNION ALL SELECT kind,organization_id,project_id,author_id,id,NULL FROM harniqo.retained_reports
  )
  SELECT w.kind,w.org,w.project,w.actor,w.resource,least(w.floor_seq,t.last_seq) AS floor_seq,
    (t.org,t.project,t.actor)=(w.org,w.project,w.actor) AS same_owner
  FROM required_removals w JOIN targets t USING(kind,resource)
    LEFT JOIN removal_facts old ON (old.kind,old.org,old.project,old.actor,old.resource)=
      (w.kind,w.org,w.project,w.actor,w.resource)
  WHERE old.resource IS NULL OR old.floor_seq<w.floor_seq;
CREATE UNIQUE INDEX pending_removal_identity ON pending_removals(kind,resource);

DO $$
DECLARE item record; n integer; admitted integer;
BEGIN
  IF EXISTS(SELECT FROM pending_removals WHERE same_owner IS NOT TRUE) THEN
    RAISE EXCEPTION 'removal identity mismatch';
  END IF;
  FOR item IN SELECT * FROM pending_removals WHERE kind IN ('comparison','experiment') LOOP
    SELECT reviews,runs INTO STRICT n,admitted FROM harniqo.report_status(item.kind,item.resource);
    PERFORM harniqo.remove_reports(jsonb_build_array(jsonb_build_object(
      'kind',item.kind,'id',item.resource,'reviews',n,'runs',admitted)));
  END LOOP;
  FOR item IN SELECT r.id,r.events_pruned_through AS prior,p.floor_seq
    FROM pending_removals p JOIN harniqo.runs r ON r.id=p.resource
    WHERE p.kind='traces' AND r.events_pruned_through<p.floor_seq LOOP
    PERFORM harniqo.remove_trace_ranges(jsonb_build_array(jsonb_build_array(item.id,item.prior,item.floor_seq)));
  END LOOP;
  FOR item IN SELECT * FROM pending_removals WHERE kind IN ('history','audit') LOOP
    IF item.kind='history' THEN
      IF NOT EXISTS(SELECT FROM harniqo.runs WHERE id=item.resource AND events_pruned_through=last_seq) THEN
        RAISE EXCEPTION 'missing replay removal for cleared history';
      END IF;
      n:=1;
    ELSE
      SELECT (SELECT count(*) FROM harniqo.output_approval_audit a JOIN harniqo.output_approvals b
        ON b.id=a.approval_id WHERE b.run_id=item.resource)
        +(SELECT count(*) FROM harniqo.input_audit a JOIN harniqo.input_requests b
        ON b.id=a.request_id WHERE b.run_id=item.resource) INTO n;
      IF n=0 THEN CONTINUE; END IF;
    END IF;
    PERFORM harniqo.remove_content(item.kind,jsonb_build_object('items',jsonb_build_array(
      jsonb_build_array(item.resource,n)),'ranges',NULL,'changed',n));
  END LOOP;
END $$;

-- Only the schema owner may detach a snapshot or mark an object for GC.
-- An old storage ACK cannot be used to free space on the replacement store.
GRANT SELECT ON pending_removals TO harniqo_migrator;
SET LOCAL ROLE harniqo_migrator;
INSERT INTO harniqo.file_removals(run_id,object_id,file_id)
  SELECT DISTINCT r.id,o.id,u.id FROM pending_removals p JOIN harniqo.workbench_uploads u ON u.id=p.resource
  JOIN harniqo.workbench_objects o ON o.object_key=u.object_key
  JOIN harniqo.input_snapshot_files f ON (f.organization_id,f.project_id,f.principal_id,f.file_id)=(p.org,p.project,p.actor,u.id)
  JOIN harniqo.runs r ON (r.organization_id,r.project_id,r.principal_id,r.input_snapshot_id)=(p.org,p.project,p.actor,f.snapshot_id)
  WHERE p.kind='inputs' AND (u.organization_id,u.project_id,u.principal_id)=(p.org,p.project,p.actor)
  ON CONFLICT DO NOTHING;
UPDATE harniqo.input_snapshots s SET removed_at=statement_timestamp()
  FROM harniqo.input_snapshot_files f JOIN pending_removals p ON p.kind='inputs'
    AND (f.organization_id,f.project_id,f.principal_id,f.file_id)=(p.org,p.project,p.actor,p.resource)
  WHERE (s.organization_id,s.project_id,s.principal_id,s.id)=(p.org,p.project,p.actor,f.snapshot_id);
DELETE FROM harniqo.input_snapshot_files f USING pending_removals p WHERE p.kind='inputs'
  AND (f.organization_id,f.project_id,f.principal_id,f.file_id)=(p.org,p.project,p.actor,p.resource);
UPDATE harniqo.workbench_uploads u SET state='expired',expired_at=statement_timestamp(),
  verified_at=NULL,transfer_id=NULL,transfer_until=NULL FROM pending_removals p
  WHERE p.kind='inputs' AND (u.organization_id,u.project_id,u.principal_id,u.id)=(p.org,p.project,p.actor,p.resource);
INSERT INTO harniqo.file_removals(run_id,object_id,file_id)
  SELECT a.run_id,o.id,a.id FROM pending_removals p JOIN harniqo.workbench_objects o ON o.id=p.resource
    JOIN harniqo.workbench_artifacts a ON o.object_key=a.object_key
    WHERE p.kind='objects' ON CONFLICT DO NOTHING;
DELETE FROM harniqo.workbench_artifacts a USING pending_removals p,harniqo.workbench_objects o
  WHERE p.kind='objects' AND o.id=p.resource AND o.object_key=a.object_key;
UPDATE harniqo.workbench_objects o SET state='deleting',gc_after=least(gc_after,statement_timestamp())
  FROM pending_removals p WHERE p.kind='objects' AND o.id=p.resource AND o.state='registered'
    AND o.writer_until<=statement_timestamp() AND (o.claim_until IS NULL OR o.claim_until<=statement_timestamp());
RESET ROLE;

DO $$
BEGIN
  IF EXISTS(SELECT FROM pending_removals p LEFT JOIN removal_facts f USING(kind,org,project,actor,resource)
    WHERE (f.resource IS NULL OR f.floor_seq<p.floor_seq) AND p.kind<>'audit')
    OR EXISTS(SELECT FROM pending_removals p WHERE p.kind='audit' AND
      (EXISTS(SELECT FROM harniqo.input_requests WHERE run_id=p.resource)
       OR EXISTS(SELECT FROM harniqo.output_approvals WHERE run_id=p.resource))) THEN
    RAISE EXCEPTION 'incomplete removal replay';
  END IF;
END $$;
UPDATE harniqo_recovery.sites SET activated_at=clock_timestamp(),
  evidence=(data->'proofs')||jsonb_build_object('retention',(data->'approval')||jsonb_build_object(
    'captured',data#>>'{inventory,captured}','entries',(SELECT count(*) FROM required_removals),
    'replayed',coalesce((SELECT jsonb_object_agg(kind,n) FROM
      (SELECT kind,count(*) AS n FROM pending_removals GROUP BY kind) t),'{}'::jsonb)))
  FROM recovery_input WHERE epoch=(data->>'epoch')::uuid AND activated_at IS NULL
  RETURNING evidence->'retention';

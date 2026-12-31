-- Run from the private sample directory against the primary before retention.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL statement_timeout = '60s';
CREATE TEMP TABLE capacity_targets (
  organization_id uuid, project_id uuid, run_id uuid PRIMARY KEY, start_seq bigint NOT NULL
) ON COMMIT DROP;
\copy capacity_targets FROM 'targets.csv' WITH (FORMAT csv)
COPY (
  SELECT json_build_object('run',t.run_id, 'organization',t.organization_id, 'project',t.project_id,
    'principal',r.principal_id, 'first',t.start_seq, 'last',r.last_seq, 'pruned',r.events_pruned_through)
  FROM capacity_targets t
  JOIN harniqo.runs r ON r.id=t.run_id AND r.organization_id=t.organization_id AND r.project_id=t.project_id
  ORDER BY t.run_id
) TO STDOUT;
COPY (
  SELECT json_build_object('run',e.run_id,'seq',e.seq,'id',e.event_id,
    'commit',extract(epoch FROM pg_xact_commit_timestamp(e.xmin))*1000)
  FROM capacity_targets t JOIN harniqo.run_events e
    ON e.organization_id=t.organization_id AND e.project_id=t.project_id AND e.run_id=t.run_id
  WHERE e.seq > t.start_seq ORDER BY e.run_id,e.seq
) TO STDOUT;
COMMIT;

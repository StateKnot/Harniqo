-- Single-snapshot, cumulative deletion facts. Never export paths, object
-- keys, message bodies, grants, review text, credentials or storage URLs.
CREATE TEMP VIEW removal_facts AS
  SELECT 'traces'::text AS kind,organization_id AS org,project_id AS project,principal_id AS actor,
    id AS resource,events_pruned_through AS floor_seq
    FROM harniqo.runs WHERE events_pruned_through>0
  UNION ALL
  SELECT c.category,r.organization_id,r.project_id,r.principal_id,r.id,0
    FROM harniqo.content_removals c JOIN harniqo.runs r ON r.id=c.run_id
  UNION ALL
  SELECT kind,organization_id,project_id,author_id,report_id,0 FROM harniqo.report_removals
  UNION ALL
  SELECT 'inputs',organization_id,project_id,principal_id,id,0
    FROM harniqo.workbench_uploads WHERE state='expired'
  UNION ALL
  SELECT 'objects',organization_id,project_id,principal_id,id,0
    FROM harniqo.workbench_objects WHERE state IN ('deleting','deleted');

-- External text plugins cannot inherit a native driver's file, stop or approval profile.
ALTER TABLE harniqo.run_targets DROP CONSTRAINT run_targets_harness_check,
  ADD CONSTRAINT run_targets_harness_check CHECK (harness IN ('hermes','openclaw','opencode','octop')
    OR (NOT output_approval AND NOT accepts_files AND char_length(harness)<=48 AND harness COLLATE "C" ~ '^plugin-[a-z][a-z0-9]*(-[a-z0-9]+)*$'));

CREATE OR REPLACE FUNCTION harniqo.missing_features(doc jsonb,features text[],files_enabled boolean) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT ARRAY(SELECT DISTINCT f FROM unnest(features) f WHERE
    doc IS NULL OR NOT coalesce((doc->>'harness' IN ('hermes','openclaw','opencode','octop')
      OR (char_length((doc->>'harness'))<=48 AND (doc->>'harness') COLLATE "C" ~ '^plugin-[a-z][a-z0-9]*(-[a-z0-9]+)*$'
        AND doc->>'stage'='preview' AND doc->>'profile'='external' AND doc->>'integration_mode'='external_native'
        AND doc->>'stop_guarantee'='none' AND f='new_session')),false)
    OR (doc->>'harness'='openclaw' AND (
      coalesce(doc->>'profile','') NOT IN ('dedicated','external') OR doc->>'harness_version' IS DISTINCT FROM '2026.10.8'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad'
      OR f IN ('clarification','strong_stop')))
    OR (doc->>'harness'='octop' AND (
      coalesce(doc->>'profile','') NOT IN ('dedicated','external') OR doc->>'harness_version' IS DISTINCT FROM '1.0.3b1'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:8dbb51439f4ff7597352035e30e7d0099e3ba6e143fd538c9a2f4a4cd0f932c7'
      OR f NOT IN ('new_session','native_resume','files','tool_approval','usage')))
    OR (doc->>'harness'='opencode' AND (
      coalesce(doc->>'profile','') NOT IN ('dedicated','external') OR doc->>'harness_version' IS DISTINCT FROM '1.19.5'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c'
      OR f NOT IN ('new_session','native_resume','usage','tool_approval','files')))
    OR NOT coalesce(((doc->>'integration_mode'='managed_native' AND doc->>'profile' IN ('dedicated','workspace_vm'))
      OR (doc->>'integration_mode'='external_native' AND doc->>'profile'='external'
        AND f NOT IN ('strong_stop','workspace_memory','mcp_tools'))),false)
    OR doc->>'stage' NOT IN ('stable','preview')
    OR doc->'features'->(CASE WHEN f='strong_stop' THEN 'reliable_stop' ELSE f END)->>'status' IS DISTINCT FROM 'supported'
    OR (f='strong_stop' AND doc->>'stop_guarantee' NOT IN ('process_tree','workspace_vm'))
    OR (f='files' AND NOT files_enabled) ORDER BY f)
$$;

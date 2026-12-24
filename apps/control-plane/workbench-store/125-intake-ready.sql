-- The API can report whether new work is allowed without seeing the operator
-- history or taking a lock that could delay a transition. Admission triggers
-- remain authoritative at commit.
CREATE FUNCTION harniqo.intake_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (SELECT FROM harniqo_deploy.intake WHERE singleton AND mode='accepting')
$$;
REVOKE ALL ON FUNCTION harniqo.intake_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.intake_ready() TO harniqo_control;

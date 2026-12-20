-- Same RLS, transaction, lifetime and retention cursor as the associated event.
ALTER TABLE harniqo.run_events ADD COLUMN native_log jsonb CHECK (native_log IS NULL OR (
  source IS NOT NULL AND jsonb_typeof(native_log)='object' AND octet_length(native_log::text)<=4096
  AND native_log ?& ARRAY['run_id','seq','event']
  AND native_log - ARRAY['run_id','seq','event','tool','tool_call_id','duration','error','subagent_id','status']='{}'::jsonb
));

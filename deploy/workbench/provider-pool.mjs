const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const identifier=v=>typeof v==='string' && uuid.test(v);
const integer=v=>Number.isInteger(v) && v>=0 && v<=2147483647;

// This command runs in the bootstrap migrator transaction. A full replacement
// removes stale mappings. An operator must explicitly list even a single endpoint.
export async function configureProvider(client,args,privateText) {
  if(args.length!==1) throw Error('PROVIDER_POOL_FILE_REQUIRED');
  const spec=JSON.parse(await privateText(args[0],65536));
  if(!spec || typeof spec!=='object' || Object.keys(spec).length!==5 || !identifier(spec.pool_id)
    || !integer(spec.expected_revision) || !integer(spec.concurrent_limit) || !integer(spec.interactive_reserve)
    || spec.interactive_reserve>=spec.concurrent_limit || !Array.isArray(spec.endpoint_refs)
    || spec.endpoint_refs.length>1024 || !spec.endpoint_refs.every(identifier)
    || new Set(spec.endpoint_refs).size!==spec.endpoint_refs.length) throw Error('INVALID_PROVIDER_POOL');
  const {pool_id:id,expected_revision:previous,concurrent_limit:limit,interactive_reserve:reserve}=spec;
  const endpoints=[...spec.endpoint_refs].sort();
  await client.query('LOCK TABLE harniqo.provider_endpoints IN EXCLUSIVE MODE');
  const current=(await client.query(`SELECT revision,concurrent_limit,interactive_reserve,
    ARRAY(SELECT endpoint_ref FROM harniqo.provider_endpoints WHERE pool_id=$1 ORDER BY endpoint_ref) AS endpoints
    FROM harniqo.provider_pools WHERE id=$1`,[id])).rows[0];
  const receipt={pool_id:id,revision:previous+1,concurrent_limit:limit,interactive_reserve:reserve,endpoint_count:endpoints.length};
  if(current && current.revision===receipt.revision && current.concurrent_limit===limit &&
    current.interactive_reserve===reserve && current.endpoints.join()===endpoints.join()) return receipt;
  if((current?.revision??0)!==previous) throw Error('PROVIDER_POOL_CHANGED');
  if((await client.query('SELECT FROM harniqo.provider_endpoints WHERE pool_id<>$1 AND endpoint_ref=ANY($2::uuid[]) LIMIT 1',
    [id,endpoints])).rowCount) throw Error('ENDPOINT_ALREADY_ASSIGNED');
  await client.query(`INSERT INTO harniqo.provider_pools(id,revision,concurrent_limit,interactive_reserve)
    VALUES($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET revision=$2,concurrent_limit=$3,interactive_reserve=$4`,
    [id,receipt.revision,limit,reserve]);
  await client.query('DELETE FROM harniqo.provider_endpoints WHERE pool_id=$1',[id]);
  await client.query('INSERT INTO harniqo.provider_endpoints(pool_id,endpoint_ref) SELECT $1,unnest($2::uuid[])',[id,endpoints]);
  return receipt;
}

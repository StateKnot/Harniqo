import { pathToFileURL } from 'node:url';
import { contractValidator } from '../../packages/contracts/validation.ts';
import { privateJson } from '../../deploy/workbench/managed-host.mjs';
import { verifyRuntimeRun } from '../../apps/control-plane/workbench-worker/verify-runtime-run.ts';

const identifier=contractValidator('Identifier');

// Recheck terminal Runs using the API of the declared installation. No Run
// submission, approval, retry or cancellation is permitted by this tool.
export async function verifyRecordedRuns(origin,plan,request=fetch) {
  const url=URL.parse(origin);
  if (!url || url.origin!==origin || !['http:','https:'].includes(url.protocol)
      || plan.origin!==origin || typeof plan.bearer!=='string' || !/^[\x21-\x7e]+$/u.test(plan.bearer)
      || !Array.isArray(plan.runs) || !plan.runs.length || plan.runs.length>180)
    throw Error('INVALID_PLAN');
  const seen=new Set();
  for (const r of plan.runs) {
    if (!r || ![r.runId,r.sessionId,r.releaseId,r.organizationId,r.projectId].every(id=>identifier(id))
        || !['succeeded','failed','cancelled'].includes(r.state) || typeof r.harness!=='string'
        || seen.has(r.runId)) throw Error('INVALID_TARGET');
    seen.add(r.runId);
  }
  const results=[];
  for (const run of plan.runs) {
    const deadline=AbortSignal.timeout(60000);
    try {
      const result=await verifyRuntimeRun(path=>request(origin+path,{method:'GET',redirect:'error',
        headers:{authorization:'Bearer '+plan.bearer},signal:deadline}),run);
      results.push({...result,checked:true});
    } catch {
      // Do not include exceptions, URLs, response bodies or assertion details.
      results.push({run_id:run.runId,release_id:run.releaseId,checked:false});
    }
  }
  return {schema:'harniqo.runtime-runs.v1',passed:results.every(r=>r.checked),results};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    if (process.argv.length!==4) throw Error('INVALID_ARGUMENTS');
    const summary=await verifyRecordedRuns(process.argv[2],await privateJson(process.argv[3],262144));
    console.log(JSON.stringify(summary));
    if (!summary.passed) process.exitCode=1;
  } catch {
    console.error('Check the explicit platform origin, private verification plan and target identities.');
    process.exitCode=1;
  }
}

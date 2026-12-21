import assert from 'node:assert/strict';
import { contractValidator } from '@harniqo/contracts/validation';

const identifier=contractValidator('Identifier');
const validCapabilities=contractValidator<{release:{id:string;harness:string;harness_release_id:string}|null;
  deployment_revision_id:string}>('SessionCapabilities');
const validSnapshot=contractValidator<{run:{id:string;session_id:string;workspace_id:string;deployment_revision_id:string;
  scope:{organization_id:string;project_id:string};state:string;native_session:{workspace_id:string;harness_release_id:string;native_id:string}|null};
  output?:{through_seq:number;text:string};last_seq:number}>('RunSnapshot');
const validHistory=contractValidator<{runs:{id:string;state:string;deployment_revision_id:string}[]}>('RunHistoryPage');
const validPage=contractValidator<{run_id:string;events:{seq:number;run_id:string;event_id:string}[];
  next_after:number;has_more:boolean}>('EventPage');

// Use only the same read APIs available to a project member. Exercise the
// same transcript and release assertions for every adapter, including previews.
export async function verifyRuntimeRun(get:(path:string)=>Promise<Response>, expected:{
  organizationId:string; projectId:string; sessionId:string; runId:string; harness:string;
  state:'succeeded'|'failed'|'cancelled'; releaseId?:string;
}) {
  const {organizationId,projectId,sessionId,runId,harness,state}=expected;
  assert.ok([organizationId,projectId,sessionId,runId].every(id=>identifier(id)));
  const project='/v1/organizations/'+organizationId+'/projects/'+projectId;
  const session=project+'/sessions/'+sessionId;
  const path=project+'/runs/'+runId;
  const read=async (url:string)=>{
    const response=await get(url);
    assert.equal(response.status,200);
    return response.json() as Promise<unknown>;
  };
  const caps=await read(session+'/capabilities');
  assert.ok(validCapabilities(caps) && caps.release && caps.release.harness===harness);
  if(expected.releaseId) assert.equal(caps.release.id,expected.releaseId);
  const snapshot=await read(path+'?include_output=true');
  assert.ok(validSnapshot(snapshot));
  const {run,last_seq}=snapshot;
  assert.deepEqual(run.scope,{organization_id:organizationId,project_id:projectId});
  assert.equal(run.id,runId);
  assert.equal(run.session_id,sessionId);
  assert.equal(run.state,state);
  assert.equal(run.deployment_revision_id,caps.deployment_revision_id);
  if(state==='succeeded') {
    assert.ok(run.native_session?.native_id && snapshot.output && snapshot.output.text.trim());
    assert.equal(run.native_session.harness_release_id,caps.release.harness_release_id);
    assert.equal(run.native_session.workspace_id,run.workspace_id);
    assert.equal(snapshot.output.through_seq,last_seq);
  }
  const history=await read(session+'/runs?limit=50');
  assert.ok(validHistory(history) && history.runs.some(item=>item.id===runId && item.state===state
    && item.deployment_revision_id===run.deployment_revision_id));
  const ids=new Set<string>();
  let after=0;
  do {
    const page=await read(path+'/events?after='+after+'&limit=16');
    assert.ok(validPage(page) && page.run_id===runId && page.events.length);
    for(const event of page.events) {
      assert.equal(event.run_id,runId);
      assert.equal(event.seq,++after);
      assert.ok(!ids.has(event.event_id));
      ids.add(event.event_id);
    }
    assert.equal(page.next_after,after);
    assert.equal(page.has_more,after<last_seq);
  } while(after<last_seq);
  assert.equal(after,last_seq);
  return {release_id:caps.release.id,run_id:runId,state,events:after};
}

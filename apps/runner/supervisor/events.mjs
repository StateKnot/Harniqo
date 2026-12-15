import { randomUUID } from 'node:crypto';
import { contractValidator } from '../../../packages/contracts/validation.ts';
import { validNativeEventPage } from '../../control-plane/workbench-connector/event-protocol.ts';

const receiptValid=contractValidator('EventBatchReceipt');
const initial={cursor:-1,seq:0,bytes:0,state:'unobserved'};
const closed=new Set(['truncated','closed','limited']);

// One outstanding page per assignment in the Supervisor's FULL-sync SQLite
// transaction. Its immutable body, timestamps, IDs and proposed cursor survive
// lost responses. No new native frames are consumed until exact committed ACK.
export async function flushProgress({a,local,send,save}) {
  const pending=local.pendingEvents;
  if (!pending) return;
  const {batch,next}=pending;
  const receipt=await send(batch);
  const ack=receipt?.acks?.[0];
  if (!receiptValid(receipt) || receipt.batch_id!==batch.batch_id || receipt.rejected_event_ids.length ||
      receipt.acks.length!==1 || ack.level!=='committed' || ack.stream_id!==a.id ||
      ack.attempt_id!==a.owner.attempt_id || ack.binding.platform_epoch!==a.binding.platform_epoch ||
      ack.binding.lease_generation!==a.binding.lease_generation || ack.committed_through!==next.seq)
    throw Error('progress_ack_unconfirmed');
  local.follow=next;
  delete local.pendingEvents;
  save(local);
}

export async function followProgress(context, execution, signal) {
  const {a,local,save}=context;
  if (!execution.readNativeEvents || closed.has(local.follow?.state)) return false;
  const previous=local.follow ?? initial;
  const after=previous.cursor<0 ? null : previous.cursor;
  let page;
  try {
    page=await execution.readNativeEvents(local.nativeRunId,after,signal);
    if (!validNativeEventPage(page,after)) throw Error('invalid_native_page');
  } catch {
    signal.throwIfAborted();
    page={events:[],state:'unavailable'};
  }
  const next={...previous,state:page.state};
  const events=[];
  const limit=Math.min(262144,Math.floor(a.limits.max_output_bytes/4));
  const base={contract_version:'0.1.0',scope:a.scope,run_id:a.owner.run_id,attempt_id:a.owner.attempt_id,
    runtime_instance_id:a.runtime_instance_id,binding:a.binding,stream_id:a.id,observed_at:new Date().toISOString()};
  for (const frame of page.events) {
    const bytes=frame.text ? Buffer.byteLength(frame.text) : 0;
    if (frame.seq>=32768 || next.seq>=4096 || next.bytes+bytes>limit) { next.state='limited'; break; }
    next.cursor=frame.seq;
    if (!frame.tool && !frame.text) continue;
    next.bytes+=bytes;
    const event=frame.tool
      ? {type:'tool.completed',payload:{tool_call_id:frame.tool.id,outcome:frame.tool.outcome,elapsed_ms:frame.tool.elapsedMs}}
      : {type:'text.preview_delta',payload:{block_id:a.owner.attempt_id,text:frame.text}};
    events.push({...base,source_seq:++next.seq,...event});
  }
  if (events.length) {
    local.pendingEvents={batch:{batch_id:randomUUID(),native_cursor:next.cursor,events},next};
    save(local);
    await flushProgress(context);
  } else if (previous.cursor!==next.cursor || previous.state!==next.state) {
    local.follow=next;
    save(local);
  }
  return next.state==='more';
}

export function followSummary(local) {
  const follow=local.follow;
  if (!follow && !local.pendingEvents) return {};
  const {cursor,seq,state}=follow ?? initial;
  return {event_follow:{cursor,source_seq:seq,state:local.pendingEvents ? 'truncated' : closed.has(state) ? state : 'unavailable'}};
}

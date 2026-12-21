import {execFile,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {isDeepStrictEqual,promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import type {ComparisonPlan,ExperimentManifest} from '@harniqo/client/runtime';
import {manifestHash} from '../workbench-store/execution-manifest.ts';

export const harborVersion='0.30.0';
const protocol='harniqo.harbor.v1';
const worker=fileURLToPath(new URL('../../runner/evaluation/worker.py',import.meta.url));
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const interrupted=()=>new Error('evaluation_receipt_unconfirmed');
const environment=(cwd:string)=>({
  HOME:cwd,TMPDIR:cwd,HARBOR_TELEMETRY:'0',LITELLM_LOCAL_MODEL_COST_MAP:'True',HF_HUB_OFFLINE:'1',DO_NOT_TRACK:'1',
});

export async function verifyHarbor(python:string,scratch:string) {
  if(!isAbsolute(python)||!isAbsolute(scratch)) throw Error('invalid_harbor_configuration');
  const cwd=await mkdtemp(join(scratch,'harniqo-check-'));
  try {
    const {stdout}=await promisify(execFile)(python,['-I','-B',worker,'--check'],
      {cwd,env:environment(cwd),timeout:15000,killSignal:'SIGKILL',maxBuffer:16384});
    if(stdout.trim()!==harborVersion) throw Error('invalid_harbor_configuration');
  } finally {await rm(cwd,{recursive:true,force:true});}
}

export type TrialAssignment={
  plan:ExperimentManifest;ordinal:number;runId:string;attemptId:string;
  prompt:string;files:ComparisonPlan['files'];
};
export type NativeTerminal={
  runId:string;attemptId:string;state:'succeeded'|'failed'|'cancelled';output:string;lastSeq:number;
};

async function* frames(stream:AsyncIterable<Buffer>) {
  let size=0;
  let parts:Buffer[]=[];
  for await(const chunk of stream) {
    let offset=0;
    while(offset<chunk.length) {
      const end=chunk.indexOf(10,offset);
      const part=chunk.subarray(offset,end<0?chunk.length:end);
      size+=part.length;
      if(size>4*1024*1024) throw interrupted();
      parts.push(part);
      if(end<0) break;
      yield JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));
      parts=[];size=0;offset=end+1;
    }
  }
  if(size) throw interrupted();
}

// The callback must re-check the current writer and start authorization. It is
// the only code with access to platform credentials and the native Adapter.
// The parent is responsible for durable recovery if either side disappears.
export async function executeHarborTrial(config:{python:string;scratch:string},assignment:TrialAssignment,
  signal:AbortSignal,dispatch:(signal:AbortSignal)=>Promise<NativeTerminal>) {
  const {plan,ordinal,prompt,runId,attemptId}=assignment;
  const {sha256,...body}=plan;
  const t=plan.trials[ordinal-1];
  const candidate=t && plan.candidates[t.candidate-1]?.pin;
  const task=t && plan.tasks[t.task-1];
  const files=assignment.files.map(({filename,size_bytes,sha256})=>({filename,size_bytes,sha256}));
  const input=manifestHash([prompt,files]);
  if(!t||t.ordinal!==ordinal||t.issues.length||!candidate||!task||task.input_sha256!==input||
    !prompt.isWellFormed()||files.some(f=>!f.filename.isWellFormed())||
    !isAbsolute(config.python)||!isAbsolute(config.scratch)||manifestHash(body)!==sha256) throw Error('invalid_evaluation_assignment');
  const binding={experiment_id:plan.draft.experiment_id,ordinal,run_id:runId,attempt_id:attemptId,input_sha256:input,
    harness:candidate.harness,release:candidate.harness_version};
  const timeout=candidate.limits.wall_time_seconds;
  if(!Number.isSafeInteger(timeout)||timeout<1||timeout>604800) throw Error('invalid_evaluation_assignment');
  signal.throwIfAborted();
  const cwd=await mkdtemp(join(config.scratch,'harniqo-eval-'));
  try {
    const lost=new AbortController();
    const op=AbortSignal.any([signal,lost.signal,AbortSignal.timeout(timeout*1000+15000)]);
    const child=spawn(config.python,['-I','-B',worker],{cwd,stdio:['pipe','pipe','ignore'],env:environment(cwd)});
    const done=new Promise<boolean>(resolve=>{
      child.once('error',()=>{lost.abort();resolve(false);});
      child.once('close',code=>{lost.abort();resolve(code===0);});
    });
    const kill=()=>{child.kill('SIGKILL');};
    child.stdin.on('error',()=>lost.abort());
    op.addEventListener('abort',kill,{once:true});
    try {
      op.throwIfAborted();
      child.stdin.write(JSON.stringify({protocol,kind:'assignment',binding,prompt,files,timeout_seconds:timeout})+'\n');
      let terminal:NativeTerminal|undefined;
      let trace:Record<string,unknown>|undefined;
      for await(const frame of frames(child.stdout)) {
        if(frame?.protocol!==protocol||frame.executor!==harborVersion||!isDeepStrictEqual(frame.binding,binding)) throw interrupted();
        if(frame.kind==='dispatch'&&!terminal&&frame.prompt_sha256===digest(prompt)) {
          op.throwIfAborted();
          // Lost workers must not hold a slot forever if the transport is slow
          // to acknowledge cancellation. Native reconciliation remains durable.
          const cancelled=Promise.withResolvers<never>();
          const abort=()=>cancelled.reject(signal.aborted?signal.reason:interrupted());
          op.addEventListener('abort',abort,{once:true});
          try {terminal=await Promise.race([dispatch(op),cancelled.promise]);}
          finally {op.removeEventListener('abort',abort);}
          op.throwIfAborted();
          if(terminal.runId!==runId||terminal.attemptId!==attemptId||!Number.isSafeInteger(terminal.lastSeq)||terminal.lastSeq<1
            ||!terminal.output.isWellFormed()||terminal.output.length>524288||[...terminal.output].length>262144) throw interrupted();
          child.stdin.end(JSON.stringify({protocol,kind:'terminal',binding,state:terminal.state,
            output:terminal.output,last_seq:terminal.lastSeq})+'\n');
        } else if(frame.kind==='result'&&terminal&&!trace) {
          const a=frame.trace;
          if(frame.state!==terminal.state||frame.last_seq!==terminal.lastSeq||a?.schema_version!=='ATIF-v1.8'
            ||a.trajectory_id!==attemptId||a.session_id!==runId||a.agent?.name!==candidate.harness
            ||a.agent.version!==candidate.harness_version||a.steps?.length!==2
            ||a.steps[0]?.source!=='user'||a.steps[0].message!==prompt||a.steps[1]?.source!=='agent'
            ||a.steps[1].message!==terminal.output||!isDeepStrictEqual(a.steps[1].extra,{
              ...binding,state:terminal.state,last_seq:terminal.lastSeq,output_sha256:digest(terminal.output)
            })) throw interrupted();
          trace=a;
        } else throw interrupted();
      }
      if(!await done||!terminal||!trace||signal.aborted) throw interrupted();
      return {terminal,trace,receipt:(trace.steps as {extra:unknown}[])[1]!.extra};
    } finally {
      op.removeEventListener('abort',kill);
      kill();
      await done;
    }
  } finally {await rm(cwd,{recursive:true,force:true});}
}

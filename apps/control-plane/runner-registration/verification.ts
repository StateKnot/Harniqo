import type {JudgeVerifier,BrowserVerifier,CodeVerifier,DocumentVerifier} from '@harniqo/client/runtime';
import type {Pool} from 'pg';
import {contractValidator} from '@harniqo/contracts/validation';
import type {ObjectStore} from '../workbench-assets/object-store.ts';
import {checkedBytes} from '../workbench-assets/store.ts';
import {signBrokerLease,verifyBrokerStop,type InternalBrokerLease,type VmKeys,type VmStop} from './vm-authority.ts';

export type GradingRunner={runner:Pool;fp:string;epoch:string;build:string;policy:string};
type Owner={kind:'verification_attempt';verification_attempt_id:string;trial_id:string};
type StoredLease={
  owner:Owner;agent_attempt_id:string;output_sha256:string;artifact_sha256:string|null;
  scope:{organization_id:string;project_id:string};verifier_revision_id:string;_broker:InternalBrokerLease};
type Material={
  owner:Owner;agent_attempt_id:string;verifier_revision_id:string;version_sha256:string;verifier_sha256:string;
  kind:'exact_text'|'artifact_sha256'|'file'|'code'|'browser'|'judge';page_base64?:string;success_condition:string;
  verifier:JudgeVerifier|BrowserVerifier|CodeVerifier|DocumentVerifier|{kind:'exact_text';expected:string}|{kind:'artifact_sha256';filename:string;sha256:string};
  output:string;output_sha256:string;artifact:null|{filename:string;size_bytes:number;sha256:string};
};
type Delivery={material:Material;object_key:string|null;expires_at:number};
const validOwner=contractValidator<Owner>('ExecutionOwner');
const validResult=contractValidator('VerificationResult');
const identity=(r:GradingRunner)=>[r.fp,r.epoch,r.build,r.policy];
const invalid=()=>Object.assign(Error('invalid_verification_binding'),{code:'22023'});

export async function claimVerification(r:GradingRunner,requestId:string,resourceId:string,keys:VmKeys){
  const {rows}=await r.runner.query<{value:StoredLease|null}>(
    'SELECT harniqo.claim_verification($1,$2,$3,$4,$5,$6,$7) AS value',
    [...identity(r),requestId,resourceId,[...keys.keys()]]);
  const row=rows[0]!.value;
  if(!row) return null;
  const {_broker,owner,...rest}=row;
  if(!validOwner(owner)||owner.kind!=='verification_attempt'||_broker.purpose!=='assignment'||
    _broker.claims.attempt_id!==owner.verification_attempt_id||_broker.claims.resource_id!==resourceId||
    _broker.claims.organization_id!==rest.scope.organization_id) throw invalid();
  return {...rest,owner,broker_lease:signBrokerLease(_broker,keys)};
}

async function delivery(r:GradingRunner,id:string){
  const {rows}=await r.runner.query<{value:Delivery}>('SELECT harniqo.read_verification($1,$2,$3,$4,$5) AS value',
    [...identity(r),id]);
  const value=rows[0]!.value;
  if(!validOwner(value.material.owner)||value.material.owner.kind!=='verification_attempt'||
    value.material.owner.verification_attempt_id!==id) throw invalid();
  return value;
}

export async function verificationMaterial(r:GradingRunner,id:string) {
  return (await delivery(r,id)).material;
}

// Only fetch the artifact already pinned by the confirmed Attempt. Never
// accept a storage key, filename or an arbitrary candidate ID from a guest.
export async function verificationArtifact(r:GradingRunner,id:string,assets:ObjectStore,signal:AbortSignal){
  const {object_key,material,expires_at}=await delivery(r,id);
  if(!object_key||!material.artifact) throw invalid();
  const lease=AbortSignal.any([signal,AbortSignal.timeout(Math.max(0,expires_at*1000-Date.now()))]);
  const stream=await assets.get(object_key,lease);
  return checkedBytes(stream,material.artifact,lease,async()=>{
    if((await delivery(r,id)).object_key!==object_key) throw invalid();
  });
}

export async function finishVerification(r:GradingRunner,id:string,proof:VmStop,
  report:{reason:string;result:unknown;usage?:{prompt_tokens:number;completion_tokens:number}},keys:VmKeys){
  if(!validResult(report.result)||proof.attempt_id!==id) throw invalid();
  const issuer=verifyBrokerStop(proof,keys);
  const {rows}=await r.runner.query<{value:unknown}>('SELECT harniqo.finish_verification($1,$2,$3,$4,$5,$6,$7,$8) AS value',
    [...identity(r),id,issuer,JSON.stringify(proof),JSON.stringify(report)]);
  const result=rows[0]!.value;
  if(!validResult(result)) throw invalid();
  return result;
}

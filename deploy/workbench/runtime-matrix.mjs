// Summarize only the active catalog. Reading evidence cannot promote a release.
import {createHash} from 'node:crypto';
import {contractValidator} from '../../packages/contracts/validation.ts';
import schema from '../../packages/contracts/schemas/contract.schema.json' with {type:'json'};
import { core, verifyRelease } from './runtime-catalog.mjs';

const features=Object.keys(schema.$defs.RuntimeFeatures.properties);
const faultCases=['authorization_denied','wrong_model_rejected','foreign_session_denied',
  'disconnect_no_duplicate','restart_reconciled','fault_isolated'];
const approvalCases=['approval_denied','approval_expired','approval_revoked','approval_replay_denied'];
const native=new Set(['hermes','openclaw','opencode','octop']);
const identifier=contractValidator('Identifier');
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/u.test(value);

function requiredFaults(doc) {
  return [...faultCases,...(doc.features.tool_approval.status==='supported'?approvalCases:['approval_required_blocked']),
    ...(doc.profile==='external'?['external_management_denied']:[])];
}

// The catalog hash covers these results and their trace digests. The operator
// reviews the private traces separately. Component fixtures never count.
function observations(report) {
  if (!Array.isArray(report.cases) || !report.cases.length) return null;
  const result=new Set();
  for (const entry of report.cases) {
    if (!entry || typeof entry.name!=='string' || !entry.name.trim() || result.has(entry.name)
        || entry.result!=='passed' || !digest(entry.trace_sha256))
      return null;
    result.add(entry.name);
  }
  return result;
}

// A platform parameter pin may identify runtime defaults. Compare the resolved
// values with each upstream observation separately, never with that opaque pin.
function modelExecution(reports) {
  let binding,missing=false;
  for (const report of reports.values()) {
    const observation=report.cases.find(c=>c.name==='model_configuration');
    if (!observation) continue;
    if (!Object.hasOwn(observation,'execution')) {
      missing=true;
      continue;
    }
    const x=observation.execution;
    if (!x || !identifier(x.endpoint_ref) || !digest(x.parameters_sha256) ||
        !digest(x.effective_parameters_sha256) || !Array.isArray(x.calls) || !x.calls.length) return null;
    const seen=new Set();
    for (const call of x.calls) {
      if (!call || !digest(call.trace_sha256) || seen.has(call.trace_sha256) ||
          call.served_model!==report.support.model || call.endpoint_ref!==x.endpoint_ref ||
          call.effective_parameters_sha256!==x.effective_parameters_sha256) return null;
      seen.add(call.trace_sha256);
    }
    const endpoint_sha256=createHash('sha256').update(x.endpoint_ref).digest('hex');
    if (binding && (binding.endpoint_sha256!==endpoint_sha256 || binding.parameters_sha256!==x.parameters_sha256 ||
        binding.effective_parameters_sha256!==x.effective_parameters_sha256)) return null;
    binding={endpoint_sha256,parameters_sha256:x.parameters_sha256,effective_parameters_sha256:x.effective_parameters_sha256};
  }
  return missing?undefined:binding;
}

function assess({manifest:doc,blocked},reports,evidence) {
  const capabilities={};
  for (const name of features) {
    const claim=doc.features[name];
    const supported=claim?.status==='supported';
    const ids=supported?claim.evidence_ids.filter(id=>reports.get(id)?.has(name)):[];
    capabilities[name]={status:claim?.status??'unknown',evidence_ids:ids,
      verified:supported && ids.length>0 && !blocked.includes(name)};
  }
  const missing_faults=requiredFaults(doc).filter(name=>![...reports.values()].some(set=>set.has(name)));
  const missing_core=core.filter(name=>!capabilities[name].verified);
  const unverified_claims=features.filter(name=>capabilities[name].status==='supported' && !capabilities[name].verified);
  const eligible=doc.stage==='stable' && native.has(doc.harness) && doc.integration_mode!=='delegated_composition'
    && !missing_core.length && !unverified_claims.length && !missing_faults.length && evidence==='checked';
  const {id,harness,harness_version,harness_release_id,adapter_version,adapter_release_id,image_digest,
    stage,profile,integration_mode,stop_guarantee}=doc;
  return {id,harness,harness_version,harness_release_id,adapter_version,adapter_release_id,image_digest,
    stage,profile,integration_mode,stop_guarantee,evidence,capabilities,missing_core,missing_faults,unverified_claims,eligible};
}

// Reject the whole matching group on a conflicting result, even when a
// second report independently contains all the required passes.
function assessNative(row,reports) {
  const cases=new Map();
  for (const [id,report] of reports) {
    const names=observations(report);
    if (!names || (report.support && report.support.served_model!==report.support.model))
      return assess(row,new Map(),'unavailable_or_invalid');
    cases.set(id,names);
  }
  return assess(row,cases,cases.size?'checked':'unavailable_or_invalid');
}

// The AC-15 catalog can contain historical reports without model attribution.
// Only evidence for the same release, build, adapter, model and configuration
// participates in an M8 support decision.
async function evaluate(row,readReport,target) {
  const doc=row.manifest;
  const data=new Map();
  try {
    await verifyRelease(doc,async id=>{
      const text=await readReport(id);
      data.set(id,JSON.parse(text));
      return text;
    });
  } catch {
    return [assess(row,new Map(),'unavailable_or_invalid')];
  }
  const nativeReports=[...data].filter(([,r])=>r.suite==='harniqo.native.v1' && r.environment==='native');
  if (!target) {
    if ([...data.values()].some(report=>Object.hasOwn(report,'support')))
      return [assess(row,new Map(),'source_required')];
    return [assessNative(row,nativeReports)];
  }
  const pin=target.pins.find(p=>p.harness===doc.harness && p.harness_version===doc.harness_version
    && p.adapter_version===doc.adapter_version && p.image_digest===doc.image_digest);
  const groups=new Map();
  for (const [id,report] of nativeReports) {
    const binding=report.support;
    if (!pin || !binding || binding.source!==target.source || binding.adapter_sha256!==pin.adapter_sha256
      || !pin.models.includes(binding.model)
      || !digest(binding.configuration_sha256)) continue;
    const key=JSON.stringify([binding.model,binding.configuration_sha256]);
    if (!groups.has(key)) groups.set(key,new Map());
    groups.get(key).set(id,report);
  }
  if (!groups.size) return [assess(row,new Map(),pin?'missing_model_evidence':'unpinned_release')];
  return [...groups].map(([key,reports])=>{
    const [model,configuration_sha256]=JSON.parse(key);
    let assessment=assessNative(row,reports);
    // Historical reports retain their version scope. Contradictory observations
    // invalidate this group even if a different report has a valid observation.
    const execution=assessment.eligible?modelExecution(reports):undefined;
    if (execution===null) assessment=assess(row,new Map(),'unavailable_or_invalid');
    // A private effective configuration and a published platform option have
    // different digests. Never infer the second from the first or from a subset.
    const published=new Set([...reports.values()].map(r=>r.support.platform_configuration_sha256));
    const [platform_configuration_sha256]=published;
    const linked=assessment.eligible && published.size===1 && digest(platform_configuration_sha256);
    return {...assessment,model,configuration_sha256,adapter_sha256:pin.adapter_sha256,
      ...(linked?{platform_configuration_sha256}:{}),
      ...(linked && execution?{execution}:{}),
      report_sha256:doc.evidence.filter(e=>reports.has(e.id)).map(e=>e.report_sha256).sort()};
  });
}

export async function releaseMatrix(rows,readReport,target) {
  const releases=[];
  // An unreadable report on one release must not hide the other deployments.
  for (const row of rows) releases.push(...await evaluate(row,readReport,target));
  const qualified=[...new Set(releases.filter(r=>r.eligible).map(r=>r.harness))].sort();
  const missing_targets=[...native].filter(h=>!releases.some(r=>r.harness===h && r.integration_mode!=='delegated_composition'));
  const format=target?{schema:'harniqo.runtime-support.v1',source:target.source}:{schema:'harniqo.runtime-matrix.v1'};
  return {...format,qualified,minimum_distinct_met:qualified.length>=3,missing_targets,releases};
}

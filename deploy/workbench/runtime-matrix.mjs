// Summarize only the active catalog. Reading evidence cannot promote a release.
import schema from '../../packages/contracts/schemas/contract.schema.json' with {type:'json'};
import { core, verifyRelease } from './runtime-catalog.mjs';

const features=Object.keys(schema.$defs.RuntimeFeatures.properties);
const faultCases=['authorization_denied','wrong_model_rejected','foreign_session_denied',
  'disconnect_no_duplicate','restart_reconciled','fault_isolated'];
const approvalCases=['approval_denied','approval_expired','approval_revoked','approval_replay_denied'];
const native=new Set(['hermes','openclaw','opencode','octop']);

function requiredFaults(doc) {
  return [...faultCases,...(doc.features.tool_approval.status==='supported'?approvalCases:['approval_required_blocked']),
    ...(doc.profile==='external'?['external_management_denied']:[])];
}

// The catalog hash covers these results and their trace digests. The operator
// reviews the private traces separately. Component fixtures never count.
function observations(report) {
  const result=new Set();
  if (report?.suite!=='harniqo.native.v1' || report.environment!=='native' || !Array.isArray(report.cases)) return result;
  for (const entry of report.cases) {
    if (!entry || typeof entry.name!=='string' || result.has(entry.name)
        || entry.result!=='passed' || typeof entry.trace_sha256!=='string' || !/^[a-f0-9]{64}$/u.test(entry.trace_sha256))
      return new Set();
    result.add(entry.name);
  }
  return result;
}

async function assess({manifest:doc,blocked},readReport) {
  const reports=new Map();
  let evidence='checked';
  try {
    await verifyRelease(doc,async id=>{
      const text=await readReport(id);
      reports.set(id,observations(JSON.parse(text)));
      return text;
    });
  } catch {
    reports.clear();
    evidence='unavailable_or_invalid';
  }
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

export async function releaseMatrix(rows,readReport) {
  const releases=[];
  // An unreadable report on one release must not hide the other deployments.
  for (const row of rows) releases.push(await assess(row,readReport));
  const qualified=[...new Set(releases.filter(r=>r.eligible).map(r=>r.harness))].sort();
  const missing_targets=[...native].filter(h=>!releases.some(r=>r.harness===h && r.integration_mode!=='delegated_composition'));
  return {schema:'harniqo.runtime-matrix.v1',qualified,minimum_distinct_met:qualified.length>=3,missing_targets,releases};
}

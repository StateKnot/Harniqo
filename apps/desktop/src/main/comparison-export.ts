import {isHarness} from '@harniqo/client/harness-id';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validComparisonReport, type Comparison, type ComparisonAnalysis, type ComparisonMeasurement, type ComparisonProgress, type ComparisonReview, type ComparisonRun} from '@harniqo/client/runtime';

const terminal=(state:string)=>['succeeded','failed','cancelled'].includes(state);
const digest=(text:string)=>createHash('sha256').update(text,'utf8').digest('hex');

function statement(m:ComparisonMeasurement) {
  for(const cost of [m.model_cost,m.environment_cost])
    if(cost.precision==='actual') return cost.settlement_id;
}

function consistentCosts(m:ComparisonMeasurement) {
  const id=statement(m);
  return [m.model_cost,m.environment_cost].every(cost=>cost.precision==='unknown'
    || (cost.precision==='actual' ? m.billing==='settled' && cost.settlement_id===id : m.billing!=='settled'));
}

// A terminal measurement can still acquire a late bill or lose retained
// events. Previously reported usage and settled statements are immutable.
function matchesMeasurement(seen:ComparisonMeasurement,next:ComparisonMeasurement|null,mode:'refresh'|'export') {
  if(!next || next.active_phase!==null || seen.run_id!==next.run_id || seen.attempt_id!==next.attempt_id
    || (seen.events_pruned && !next.events_pruned)) return false;
  for(const field of ['wait_ms','startup_ms','execution_ms','decisions','answers',
    'input_tokens','output_tokens','total_tokens','environment_ms'] as const) {
    if(seen[field]!=null && seen[field]!==next[field]) return false;
  }
  if(!next.events_pruned && (['tool_starts','tool_completions','tool_failures'] as const)
    .some(field=>seen[field]!==next[field])) return false;
  if(seen.billing!=='settled') return true;
  if(next.billing!=='settled') return false;
  // A replacement statement must first appear in the visible analysis.
  if(mode==='refresh' && statement(seen)!==statement(next)) return true;
  return isDeepStrictEqual(seen.model_cost,next.model_cost)
    && isDeepStrictEqual(seen.environment_cost,next.environment_cost);
}

// Scoped to one opened comparison. Retain only the facts needed to check a
// later summary, never result text, filenames, review content or permissions.
type ReviewBinding=Pick<ComparisonReview['review'],'root_id'|'run_id'|'kind'>;
export class ComparisonExport {
  private completed=new Map<string,{
    starts:number; completions:number; failures:number; pruned:boolean;
    state:string; run:string; attempt:string|null; output:string|null;
    artifacts:number; more:boolean; manifest:string|null;
  }>();
  private reviews=new Map<string,ReviewBinding>();

  private measurements=new Map<string,ComparisonMeasurement>();

  observeAnalysis({metrics,items}:ComparisonAnalysis,progress:ComparisonProgress) {
    const next=new Map(this.measurements);
    for(const [i,m] of metrics.entries()) {
      if(!consistentCosts(m)) return false;
      const job=progress.items[i]!;
      const detail=this.completed.get(m.root_id);
      if(m.active_phase!==null || !(terminal(job.state) || detail)) continue;
      const run=detail ? detail.run : job.run_id;
      const attempt=detail ? detail.attempt : job.attempt_id;
      if(run!==m.run_id || attempt!==m.attempt_id) continue;
      const prior=this.measurements.get(m.root_id);
      if(prior && !matchesMeasurement(prior,m,'refresh')) return false;
      next.set(m.root_id,m);
    }
    if(!this.observeReviews(items)) return false;
    this.measurements=next;
    return true;
  }

  observeRun(detail:ComparisonRun) {
    if(!terminal(detail.state)) return;
    const hashes=detail.artifacts.map(file=>file.sha256).sort();
    // Journal pages overlap on refresh. Each page establishes a lower bound.
    const prior=this.completed.get(detail.root_id);
    const completed=detail.events.filter(e=>e.type==='tool.completed');
    this.completed.set(detail.root_id,{
      starts:Math.max(prior?.starts??0,detail.events.filter(e=>e.type==='tool.started').length),
      completions:Math.max(prior?.completions??0,completed.length),
      failures:Math.max(prior?.failures??0,completed.filter(e=>e.outcome==='failed').length),
      pruned:detail.pruned_through>0 || !!prior?.pruned,
      state:detail.state,run:detail.run_id,attempt:detail.attempt_id,
      output:detail.output_text===null?null:digest(detail.output_text),
      artifacts:hashes.length,more:detail.more_artifacts,manifest:hashes.length?digest(hashes.join('')):null,
    });
  }

  // Count distinct receipts across pages, refreshes and lost-response retries.
  // Retain only the binding, never the author's identity, reason or task text.
  observeReviews(records:ComparisonReview[]) {
    const page=new Map<string,ReviewBinding>();
    for(const {id,review:{root_id,run_id,kind}} of records) {
      const prior=this.reviews.get(id);
      if(page.has(id) || (prior && (prior.root_id!==root_id || prior.run_id!==run_id || prior.kind!==kind))) return false;
      page.set(id,{root_id,run_id,kind});
    }
    for(const [id,binding] of page) this.reviews.set(id,binding);
    return true;
  }

  matches(report:unknown,saved:Comparison,progress?:ComparisonProgress) {
    const {plan}=saved;
    if(!validComparisonReport(report) || report.comparison_id!==saved.id || report.snapshot_sha256!==plan.snapshot_sha256
      || report.organization_id!==plan.organization_id || report.project_id!==plan.project_id
      || !isDeepStrictEqual(report.origin,saved.origin??null) || report.input_sha256!==plan.input_sha256
      || report.items.length!==plan.candidates.length) return false;
    for(const field of ['run_id','attempt_id'] as const) {
      const ids=report.items.map(item=>item[field]).filter(Boolean);
      if(new Set(ids).size!==ids.length) return false;
    }
    const counts=new Map<string,{choice:number;note:number}>();
    for(const {root_id,run_id,kind} of this.reviews.values()) {
      const entry=report.items.find(item=>item.root_id===root_id);
      if(!entry || (run_id!==null && entry.run_id!==run_id)) return false;
      const count=counts.get(root_id)??{choice:0,note:0};
      count[kind]++;
      counts.set(root_id,count);
    }
    return report.items.every((item,i)=>{
      const candidate=plan.candidates[i]!;
      const harness=isHarness(candidate.harness)?candidate.harness:'other';
      if(item.harness!==harness || item.root_id!==candidate.session_id || item.deployment_id!==candidate.deployment_id
        || item.deployment_revision_id!==candidate.deployment_revision_id
        || item.configuration_sha256!==candidate.configuration_sha256 || item.release_id!==candidate.release_id
        || item.integration_mode!==candidate.integration_mode
        || (item.metrics && (item.metrics.root_id!==item.root_id || item.metrics.run_id!==item.run_id
          || item.metrics.attempt_id!==item.attempt_id))) return false;
      const job=progress?.items[i];
      if(job && (item.state==='not_started' || (job.run_id && job.run_id!==item.run_id)
        || (job.attempt_id && job.attempt_id!==item.attempt_id)
        || (terminal(job.state) && (job.state!==item.state || job.run_id!==item.run_id)))) return false;
      if((['not_started','pending','preparing'].includes(item.state) && item.run_id)
        || (!item.run_id && !['not_started','pending','preparing','failed','cancelled'].includes(item.state))
        || (item.artifact_count===0)!==(item.artifacts_sha256===null)
        || (!item.run_id && (item.attempt_id || item.output_sha256 || item.artifact_count || item.choices))
        || (item.choices && !terminal(item.state))) return false;
      const measurement=this.measurements.get(item.root_id);
      if(item.metrics && !consistentCosts(item.metrics)) return false;
      if(measurement && !matchesMeasurement(measurement,item.metrics,'export')) return false;
      const reviews=counts.get(item.root_id);
      if(reviews && (item.choices<reviews.choice || item.notes<reviews.note)) return false;
      const seen=this.completed.get(item.root_id);
      if(!seen) return true;
      const m=item.metrics;
      if(!m || (!m.events_pruned && (seen.pruned || (m.tool_starts??0)<seen.starts
        || (m.tool_completions??0)<seen.completions || (m.tool_failures??0)<seen.failures))) return false;
      return item.state===seen.state && item.run_id===seen.run && item.attempt_id===seen.attempt
        && item.output_sha256===seen.output && (seen.more ? item.artifact_count>seen.artifacts
          : item.artifact_count===seen.artifacts && item.artifacts_sha256===seen.manifest);
    });
  }
}

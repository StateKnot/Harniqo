import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validComparisonReport, type Comparison, type ComparisonProgress, type ComparisonReview, type ComparisonRun} from '@harniqo/client/runtime';

const terminal=(state:string)=>['succeeded','failed','cancelled'].includes(state);
const digest=(text:string)=>createHash('sha256').update(text,'utf8').digest('hex');

// Scoped to one opened comparison. Retain only the facts needed to check a
// later summary, never result text, filenames, review content or permissions.
export class ComparisonExport {
  private completed=new Map<string,{
    state:string; run:string; attempt:string|null; output:string|null;
    artifacts:number; more:boolean; manifest:string|null;
  }>();
  private reviews=new Map<string,{choice:number;note:number}>();

  observeRun(detail:ComparisonRun) {
    if(!terminal(detail.state)) return;
    const hashes=detail.artifacts.map(file=>file.sha256).sort();
    this.completed.set(detail.root_id,{
      state:detail.state,run:detail.run_id,attempt:detail.attempt_id,
      output:detail.output_text===null?null:digest(detail.output_text),
      artifacts:hashes.length,more:detail.more_artifacts,manifest:hashes.length?digest(hashes.join('')):null,
    });
  }

  // Pages can overlap and receipts can be replayed. Each batch gives a lower
  // bound for that candidate, not a delta to add to the previous count.
  observeReviews(records:ComparisonReview[]) {
    const page=new Map<string,{choice:number;note:number}>();
    for(const {review} of records) {
      const counts=page.get(review.root_id)??{choice:0,note:0};
      counts[review.kind]++;
      page.set(review.root_id,counts);
    }
    for(const [root,counts] of page) {
      const known=this.reviews.get(root);
      this.reviews.set(root,{choice:Math.max(known?.choice??0,counts.choice),note:Math.max(known?.note??0,counts.note)});
    }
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
    return report.items.every((item,i)=>{
      const candidate=plan.candidates[i]!;
      const harness=['hermes','opencode','openclaw','octop'].includes(candidate.harness)?candidate.harness:'other';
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
      const reviews=this.reviews.get(item.root_id);
      if(reviews && (item.choices<reviews.choice || item.notes<reviews.note)) return false;
      const seen=this.completed.get(item.root_id);
      if(!seen) return true;
      return item.state===seen.state && item.run_id===seen.run && item.attempt_id===seen.attempt
        && item.output_sha256===seen.output && (seen.more ? item.artifact_count>seen.artifacts
          : item.artifact_count===seen.artifacts && item.artifacts_sha256===seen.manifest);
    });
  }
}

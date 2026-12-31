import type {DispositionCommand,DispositionImpact} from '@harniqo/client/runtime';

export function removalCategory(action:DispositionCommand['action']) {
  switch(action) {
    case 'delete_reports': return 'reports';
    case 'delete_history': return 'history';
    case 'delete_audit': return 'audit';
    case 'delete_inputs': return 'inputs';
    case 'delete_artifacts': return 'artifacts';
    case 'delete_traces': return 'traces';
    default: return undefined;
  }
}

export function reviewedConfirmation(p:DispositionImpact,action:DispositionCommand['action']) {
  const category=removalCategory(action);
  if(!category) return p.confirmation;
  const row=p.categories[category];
  const token=category==='traces'?p.trace_confirmation:p[`${category}_confirmation`];
  if(!token||p.active_runs||p.uncertain_runs||p.pending_writers||p.unsettled_runs||p.effective.hold
    ||!p.effective.days[category]||!row.total||row.within_retention||row.linked
    ||(category==='reports'&&(!p.report_selection||p.report_selection.length!==row.total||
      new Set(p.report_selection.map(r=>r.kind+'/'+r.id)).size!==row.total))
    ||(category==='history'&&p.categories.traces.total&&!p.trace_confirmation)
    ||(category==='traces'&&p.categories.reports.total)) return undefined;
  const tokens=[p.confirmation,p.reports_confirmation,p.history_confirmation,p.audit_confirmation,p.inputs_confirmation,p.artifacts_confirmation,p.trace_confirmation];
  return tokens.filter(t=>t===token).length===1?token:undefined;
}

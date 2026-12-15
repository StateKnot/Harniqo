import type { HarnessRun } from '../shared/interface';

const toolOutcomes = { succeeded: '成功', failed: '失败', denied: '已拒绝', cancelled: '已取消' } as const;
const captureIssues = {
  truncated: '执行过程记录有缺口，部分工具调用或预览内容可能缺失。',
  limited: '过程记录已达到采集上限，后续步骤未记录。',
  unavailable: '未取得完整的执行过程记录，无法确认全部工具调用。',
};

export function RunActivity({ run }: { run: HarnessRun }) {
  const state = run.activityState;
  const issue = state && state !== 'closed' ? captureIssues[state] : undefined;
  if (!run.tools?.length && !run.eventsPruned && !issue) return null;
  return <div className="workbench-turn">
    <h4>执行过程</h4>
    {issue && <p className="workbench-run-message">{issue}</p>}
    {run.eventsPruned && <p className="workbench-run-message">早期过程记录已过保留期。</p>}
    {(issue || run.eventsPruned) && run.reply && <p>下方是平台单独保存的最终回复。</p>}
    {run.hasEarlierTools && <p>仅展示最近 {run.tools?.length} 次工具调用。</p>}
    {run.tools?.length ? <ul>{run.tools.map((tool, index) => <li key={index}>
      <bdi>{tool.callId}</bdi> · {toolOutcomes[tool.outcome]} · {tool.elapsedMs} 毫秒
    </li>)}</ul> : null}
  </div>;
}

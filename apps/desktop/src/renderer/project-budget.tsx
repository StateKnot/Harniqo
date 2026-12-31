import {UsagePanel} from './usage-limits';
import { useEffect, useState } from 'react';
import type { ProjectRunBudget, WorkspaceResult } from '../shared/interface';

const count = new Intl.NumberFormat('zh-CN');
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });

function BudgetSummary({ budget }: { budget: ProjectRunBudget }) {
  const { spend } = budget;
  const left = budget.runLimit - budget.admittedRuns;
  const available = Math.max(0, budget.concurrentLimit - budget.activeReservations);
  return <>
    <dl className="admission-facts">
      <div><dt>项目剩余次数</dt><dd>{count.format(left)} / {count.format(budget.runLimit)}</dd></div>
      <div><dt>可用并发位</dt><dd>{count.format(available)} / {count.format(budget.concurrentLimit)}</dd></div>
      <div><dt>已占用</dt><dd>{count.format(budget.activeReservations)}</dd></div>
    </dl>
    {spend && <>
      <dl className="admission-facts">
        <div><dt>可用金额</dt><dd>{spend.remaining} {spend.currency}</dd></div>
        <div><dt>已预留</dt><dd>{spend.held} {spend.currency}</dd></div>
        <div><dt>已结算</dt><dd>{spend.settled} {spend.currency}</dd></div>
      </dl>
      <p>项目上限 {spend.amountLimit} {spend.currency}，每次运行预留 {spend.perRunHold} {spend.currency}，独立评分另计。执行与评分合计待结算 {count.format(spend.awaitingBills)} 次。</p>
      {spend.exhausted && <p role="status">可用金额不足以预留下次运行费用。</p>}
    </>}
    {!left && <p role="status">项目运行次数已用完。</p>}
    {!available && <p role="status">项目并发已满，请等待在途任务释放。</p>}
    {budget.organizationRunExhausted && <p role="status">组织运行次数已用完。</p>}
    {budget.organizationConcurrencyExhausted && <p role="status">组织并发已满。</p>}
    <details>
      <summary>额度说明 · <time dateTime={budget.observedAt}>{time.format(new Date(budget.observedAt))}</time></summary>
      <p>本项目已受理 {count.format(budget.admittedRuns)} 次。每次受理扣一次，失败或取消仍计入。重复确认同一指令不会重复扣减。</p>
      <p>排队、执行和等待停止确认都会占用并发位。平台确认结束后释放并发位。其他项目可能占用组织额度，下发时平台会重新检查。</p>
      {spend
        ? <p>任务未开始执行就结束时释放预留。执行后即使失败或取消，预留也会保留到对账完成。实际账单可能超过预留金额。单次估算见「本次用量」。</p>
        : <p>这里仅统计次数和并发。实际费用可能包含在途请求和延迟账单，单次估算见运行详情的「本次用量」。</p>}
    </details>
  </>;
}

export function ProjectBudget({ deploymentId, activeRun, rejected }: {
  deploymentId: string; activeRun: boolean; rejected: boolean;
}) {
  const [expanded,setExpanded]=useState(false);
  const [value, setValue] = useState<WorkspaceResult<ProjectRunBudget>>();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    setValue(undefined);
    void window.harniqo.readProjectRunBudget(deploymentId)
      .catch(() => ({ ok: false, error: 'business_unavailable' }) as const)
      .then(result => { if (current) setValue(result); });
    return () => { current = false; };
  }, [deploymentId, refresh, activeRun, rejected]);
  return <section className="project-budget" aria-label="项目运行额度">
    <div className="workbench-heading">
      <strong>项目运行额度</strong>
      <button type="button" aria-expanded={expanded} onClick={()=>setExpanded(x=>!x)}>
        {expanded?'收起用量':'用量与配额'}
      </button>
      <button type="button" disabled={!value} onClick={() => setRefresh(n => n + 1)}>刷新额度</button>
    </div>
    {!value ? <p role="status">正在获取额度…</p> : value.ok ? <BudgetSummary budget={value} />
      : <p role="status">{value.error === 'access_denied' ? '当前账号无权查看项目额度。'
        : value.error === 'sign_in_required' ? '请重新登录后查看额度。' : '暂时无法读取额度，下发时以平台检查结果为准。'}</p>}
    {expanded&&(!value||value.ok)&&<UsagePanel deploymentId={deploymentId} onChange={()=>setRefresh(n=>n+1)}/>}
  </section>;
}

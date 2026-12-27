import { useEffect, useState } from 'react';
import type { GatewayBudget, HarnessEnvironmentUsage, HarnessUsagePage, HarnessUsageRecord, WorkspaceResult } from '../shared/interface';

const counts = new Intl.NumberFormat('zh-CN');
const recordedTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });

type Cost = HarnessUsageRecord['cost'] | HarnessEnvironmentUsage['cost'];

function Charge({ cost, label }: { cost: Cost; label: string }) {
  return <div><dt>{label}</dt><dd>{cost === 'unknown' ? '未知' : <>估算 <bdi>{cost.amount} {cost.currency}</bdi></>}</dd></div>;
}

function Rates({ cost }: { cost: Cost }) {
  if (cost === 'unknown') return null;
  return <>
    <p>按平台配置的单价估算，最终金额以结算为准。</p>
    <p>{'inputPerMillion' in cost
      ? `每百万 token 输入 ${cost.inputPerMillion} ${cost.currency}，输出 ${cost.outputPerMillion} ${cost.currency}`
      : `每秒占用 ${cost.environmentPerSecond} ${cost.currency}`}</p>
    <p>价格版本 <bdi>{cost.priceVersion}</bdi></p>
  </>;
}

const sourceNames:Record<HarnessUsageRecord['measurement']['source'],string>={
  hermes_admission_usage:'Hermes 原生上报',
  openclaw_history_usage:'OpenClaw 本轮历史',
  opencode_message_usage:'OpenCode 本轮消息',
  octop_service_usage:'Octop 完整服务 · 本轮调用',
  unavailable:'未取得原生计数',
};

type TrialUsage = { first: string | null; retry: string | null; model: string | undefined };

function Observation({ record, trial }: { record: HarnessUsageRecord; trial: TrialUsage | undefined }) {
  const { measurement } = record;
  const tokens = measurement.source !== 'unavailable' ? measurement.tokens : undefined;
  const format = (value?: number) => value === undefined ? '未知' : counts.format(value);
  return <li>
    <dl className="run-usage-fields">
      {trial && <div><dt>执行尝试</dt><dd>{trial.retry ? '重试' : '首次'}</dd></div>}
      <div><dt>{trial ? '上报模型' : '模型'}</dt><dd><bdi>{record.model ?? '未上报'}</bdi>
        {trial?.model && record.model && trial.model !== record.model && <p role="alert">上报模型与计划不一致。</p>}
      </dd></div>
      <div><dt>用量来源</dt><dd>{sourceNames[measurement.source]}</dd></div>
      <div><dt>输入 tokens</dt><dd>{format(tokens?.input)}</dd></div>
      <div><dt>输出 tokens</dt><dd>{format(tokens?.output)}</dd></div>
      <div><dt>总 tokens</dt><dd>{format(tokens?.total)}</dd></div>
      <Charge cost={record.cost} label="模型费用" />
    </dl>
    <details><summary>计量记录</summary>
      <p>记录时间 <time dateTime={record.recordedAt}>{recordedTime.format(new Date(record.recordedAt))}</time></p>
      <Rates cost={record.cost} />
      <p>执行尝试 <bdi>{record.attemptId}</bdi></p>
      <p>原生运行 <bdi>{record.nativeRunId}</bdi></p>
    </details>
  </li>;
}

function Allocation({ record, trial }: { record: HarnessEnvironmentUsage; trial: TrialUsage | undefined }) {
  const { allocatedAt, releasedAt, durationMs, limits } = record;
  const time = (value: string) => <time dateTime={value}>{recordedTime.format(new Date(value))}</time>;
  return <li>
    <dl className="run-usage-fields">
      {trial && <div><dt>执行尝试</dt><dd>{record.attemptId === trial.retry ? '重试' : '首次'}</dd></div>}
      <div><dt>环境占用时长</dt><dd>{durationMs === undefined ? '未知' : counts.format(durationMs) + ' 毫秒'}</dd></div>
      <div><dt>分配时间</dt><dd>{allocatedAt ? time(allocatedAt) : '未知'}</dd></div>
      <div><dt>释放时间</dt><dd>{releasedAt ? time(releasedAt) : '等待释放'}</dd></div>
      <Charge cost={record.cost} label="环境费用" />
      <div><dt>资源上限</dt><dd>{limits ? `${limits.vcpus} vCPU · 内存 ${counts.format(limits.memory_mib)} MiB · 磁盘 ${counts.format(limits.disk_mib)} MiB` : '未知'}</dd></div>
      <div><dt>计量来源</dt><dd>平台工作区分配记录</dd></div>
    </dl>
    <details><summary>环境计量口径</summary>
      <p>从平台独占工作区到确认释放，按毫秒记录。资源上限来自部署配置，实际 CPU 用量与云账单另计。</p>
      <Rates cost={record.cost} />
      <p>执行尝试 <bdi>{record.attemptId}</bdi></p>
    </details>
  </li>;
}

function Settlement({ spend }: { spend: NonNullable<HarnessUsagePage['spend']> }) {
  const hold = spend.originalHold + ' ' + spend.currency;
  if (spend.state === 'settled') return <section aria-label="本次费用结算">
    <strong>本次已结算 {spend.totalAmount} {spend.currency}</strong>
    <p>模型 {spend.modelAmount} {spend.currency}，环境 {spend.environmentAmount} {spend.currency}。原预留 {hold}。</p>
    <p>运维已对账 · <time dateTime={spend.settledAt}>{recordedTime.format(new Date(spend.settledAt))}</time></p>
  </section>;
  if (spend.state === 'released') return <p>本次未进入执行，已释放 {hold}。</p>;
  if (spend.state === 'awaiting_bill') return <p>本次待结算，仍预留 {hold}。最终费用未知。</p>;
  return <p>本次已预留 {hold}，最终费用待结算。</p>;
}

const denials = {
  request_limit: '已达调用次数上限。',
  output_limit: '剩余输出额度不足。',
  input_limit: '本次请求超过剩余输入额度。可缩短上下文或新建会话后重试。',
  step_limit: '已达工具步数上限，后续工具未执行。可将任务拆成多条指令。',
};

function Gateway({ budget }: { budget: GatewayBudget }) {
  const execution = budget.execution;
  const pending = budget.authorizedRequests - budget.confirmedResponses;
  return <section aria-label="受管模型网关">
    <h4>受管模型网关</h4>
    {budget.lastDenial && <p role="status">网关已拒绝请求，{denials[budget.lastDenial]}</p>}
    <dl className="run-usage-fields">
      <div><dt>已授权请求</dt><dd>{counts.format(budget.authorizedRequests)} / {counts.format(budget.maxRequests)}</dd></div>
      <div><dt>响应未确认</dt><dd>{counts.format(pending)}</dd></div>
      {execution && <>
        <div><dt>已授权工具步数</dt><dd>{counts.format(execution.authorizedToolSteps)} / {counts.format(execution.maxToolSteps)}</dd></div>
        <div><dt>已预留输入 tokens（估算）</dt><dd>{counts.format(execution.reservedInputTokens)} / {counts.format(execution.maxInputTokens)}</dd></div>
      </>}
      <div><dt>已预留输出 tokens</dt><dd>{counts.format(budget.reservedOutputTokens)} / {counts.format(budget.maxOutputTokens)}</dd></div>
      <div><dt>单次输出上限</dt><dd>{counts.format(budget.maxRequestTokens)} tokens</dd></div>
    </dl>
    {execution && <p>每个工具调用占一步，并行调用分别计数。输入按完整请求的 UTF-8 字节数估算，每字节预留一个 token。</p>}
    <p>输出按请求允许的最大值预留。模型实耗和费用另计，已授权的在途请求可能继续产生费用。</p>
    {pending > 0 && <p>未确认的请求可能仍在处理或缺少完整回执，继续占用本次额度。</p>}
  </section>;
}

const issues: Record<string, string> = {
  access_denied: '当前账号无权查看这次运行的用量。',
  sign_in_required: '登录已过期，请重新登录后查看用量。',
  history_not_found: '当前平台无法提供这次运行的用量记录。',
  business_unavailable: '用量接口暂时无法连接。',
  invalid_workbench_response: '平台返回的用量记录无法读取。',
};

function UsagePage({ runId, cursor, terminal, next, trial }: {
  runId: string; cursor: string | null; terminal: boolean; next: (cursor: string) => void; trial: TrialUsage | undefined;
}) {
  const [page, setPage] = useState<WorkspaceResult<HarnessUsagePage>>();
  useEffect(() => {
    let current = true;
    void window.harniqo.readHarnessRunUsage(runId, cursor ?? undefined)
      .catch(() => ({ ok: false, error: 'business_unavailable' }) as const)
      .then(result => { if (current) setPage(result); });
    return () => { current = false; };
  }, [runId, cursor]);
  if (!page) return <p role="status">正在读取用量…</p>;
  if (!page.ok) return <p role="alert">{issues[page.error] ?? '未能读取这次运行的用量。'}</p>;
  // A retry is allowed only before dispatch or start authorization. The
  // original attempt can consume a workspace, but cannot have a native call.
  if (trial && (page.records.some(r => r.attemptId !== (trial.retry ?? trial.first)) ||
      page.environments?.some(r => r.attemptId !== trial.first && r.attemptId !== trial.retry))) {
    return <p role="alert">用量与试验记录不一致，已隐藏本页用量。请刷新实验报告。</p>;
  }
  if (!page.spend && !page.gateway && !page.records.length && !page.environments?.length) return <p>{cursor ? '后续没有用量记录。' : terminal
    ? '这次运行没有用量记录，token 数和费用均未知。' : '这次运行尚无用量记录。'}</p>;
  return <>
    {page.spend && <Settlement spend={page.spend} />}
    {page.gateway ? <Gateway budget={page.gateway} /> : <p>没有受管模型网关记录，无法确认调用次数和输出限制。</p>}
    {!page.records.length && <p>{page.spend?.state === 'settled' ? '尚无模型用量记录，token 数未知。' : '尚无模型用量记录，token 数和模型费用均未知。'}</p>}
    <ul className="run-usage-records">
      {page.records.map(record => <Observation key={record.id} record={record} trial={trial} />)}
      {page.environments?.map(record => <Allocation key={record.id} record={record} trial={trial} />)}
    </ul>
    {page.nextCursor && <button type="button" onClick={() => next(page.nextCursor!)}>下一页用量</button>}
  </>;
}

export function RunUsage({ runId, terminal, failed = false, trial }: {
  runId: string; terminal: boolean; failed?: boolean; trial?: TrialUsage;
}) {
  const [open, setOpen] = useState(failed);
  useEffect(() => { if (failed) setOpen(true); }, [failed]);
  const [refresh, setRefresh] = useState(0);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors.at(-1) ?? null;
  return <details className="run-usage" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>本次用量</summary>
    {open && <>
      {trial && <p>计划模型 · <bdi>{trial.model ?? '未固定'}</bdi></p>}
      <button type="button" onClick={() => setRefresh(value => value + 1)}>刷新用量</button>
      {cursor && <button type="button" onClick={() => setCursors([null])}>用量首页</button>}
      {cursors.length > 1 && <button type="button" onClick={() => setCursors(previous => previous.slice(0, -1))}>上一页用量</button>}
      <UsagePage key={runId + '/' + cursor + '/' + refresh + '/' + terminal} trial={trial} runId={runId} cursor={cursor} terminal={terminal}
        next={value => setCursors(previous => [...previous.slice(-31), value])} />
    </>}
  </details>;
}

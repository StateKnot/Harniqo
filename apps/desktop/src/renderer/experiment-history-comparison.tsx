import {useReportRemoved} from './report-removal';
import {sampleIndex} from './reliability';
import {useState} from 'react';
import type {ExperimentManifest,ExperimentPage,ExperimentReport,ReportTrial} from '@harniqo/client/runtime';

type Sample={manifest:ExperimentManifest;report:ExperimentReport};
type Props=Sample & {projectId:string;denied:()=>void;errorMessage:(code:string)=>string;
  openTrial:(ordinal:number)=>void;describeTrial:(trial:ReportTrial)=>string};
type Item=ExperimentPage['items'][number];
const purposes={baseline:'正式基线',exploratory:'探索实验',reliability:'可靠性实验'};

// Manifest objects pass through JSONB and IPC. Key order is not a condition.
function same(a:unknown,b:unknown) {
  const encode=(value:unknown)=>JSON.stringify(value,(_,v:unknown)=>
    v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)):v);
  return encode(a)===encode(b);
}

type Candidate=ExperimentManifest['candidates'][number];
function candidateDifferences(a:Candidate,b:Candidate) {
  const changes:string[]=[];
  const p=a.pin,q=b.pin;
  if(a.accepts_files!==b.accepts_files) changes.push('文件支持');
  if(!same([...a.issues].sort(),[...b.issues].sort())) changes.push('可执行范围');
  if(p?.rate_version!==q?.rate_version||!same(a.estimate,b.estimate)) changes.push('费率或预估成本');
  if(a.session_id!==b.session_id||p?.configuration_sha256!==q?.configuration_sha256||
    p?.configuration_revision_id!==q?.configuration_revision_id||p?.deployment_revision_id!==q?.deployment_revision_id||
    p?.execution_target_id!==q?.execution_target_id||p?.integration_mode!==q?.integration_mode||
    p?.environment_sha256!==q?.environment_sha256||p?.parameters_sha256!==q?.parameters_sha256||
    p?.network_sha256!==q?.network_sha256||p?.model!==q?.model||p?.endpoint_ref!==q?.endpoint_ref)
    changes.push('执行配置、模型或环境');
  if(p&&q) {
    if(p.harness!==q.harness||p.harness_version!==q.harness_version||p.adapter_version!==q.adapter_version||
      p.harness_release_id!==q.harness_release_id||p.adapter_release_id!==q.adapter_release_id||p.release_id!==q.release_id||
      p.profile!==q.profile||p.stage!==q.stage||p.stop_guarantee!==q.stop_guarantee||p.image_digest!==q.image_digest)
      changes.push('运行时版本或镜像');
    if(!same(p.limits,q.limits)) changes.push('资源限制');
    if(p.memory_policy!==q.memory_policy) changes.push('记忆策略');
    if(!same(p.skills,q.skills)||!same(p.mcp,q.mcp)) changes.push('技能或 MCP');
    if(!same(p.tool_policy,q.tool_policy)||p.approval_enabled!==q.approval_enabled||
      (['capabilities','required_capabilities','disabled_by_policy'] as const).some(k=>!same([...p[k]].sort(),[...q[k]].sort())))
      changes.push('工具或审批权限');
  }
  return changes;
}

export function RerunChanges({source,preview}:{source:ExperimentManifest;preview:ExperimentManifest}) {
  // Reruns preserve the original ordered root sessions. A missing pin can
  // itself be the change, so do not match on a potentially replaced release.
  const changes=preview.candidates.map((current,i)=>{
    const before=source.candidates[i];
    if(!before||same(before,current)) return null;
    const a=before.pin,b=current.pin;
    const labels=candidateDifferences(before,current);
    if(before.deployment_id!==current.deployment_id) labels.push('部署');
    if(a?.name!==b?.name && a && b) labels.push('部署名称');
    return <li key={current.session_id}>
      <strong>候选 {i+1} · <bdi>{b?.name??a?.name??current.deployment_id}</bdi></strong>
      {' · '+(labels.join('、')||'候选记录或顺序')}
      {(!a||!b)&&<div>{b?'当前配置已恢复':'当前配置不可用'}</div>}
      {a&&b&&<>
        {a.model!==b.model&&<div>模型 · <bdi>{a.model}</bdi> → <bdi>{b.model}</bdi></div>}
        {(a.harness!==b.harness||a.harness_version!==b.harness_version)&&
          <div>Harness · <bdi>{a.harness} {a.harness_version}</bdi> → <bdi>{b.harness} {b.harness_version}</bdi></div>}
        {a.adapter_version!==b.adapter_version&&<div>Adapter · <bdi>{a.adapter_version}</bdi> → <bdi>{b.adapter_version}</bdi></div>}
      </>}
    </li>;
  });
  return <section aria-label="重跑候选变化">
    <p>固定版本重跑已阻止。请恢复原配置后重新预检，或用当前配置新建实验。</p>
    {changes.some(Boolean)&&<ul>{changes}</ul>}
  </section>;
}

function differences(current:Sample,reference:Sample) {
  const a=current.manifest,b=reference.manifest;
  const changes=new Set<string>();
  if(a.draft.purpose!==b.draft.purpose) changes.add('实验用途');
  if(a.platform_epoch!==b.platform_epoch) changes.add('平台版本');
  if(a.initial_memory!==b.initial_memory) changes.add('初始记忆');
  const sameDataset=a.dataset.id===b.dataset.id&&a.dataset.version===b.dataset.version&&a.dataset.sha256===b.dataset.sha256;
  const comparable=a.tasks.map((t,i)=>{
    const other=b.tasks[i];
    const input=other&&t.id===other.id&&t.files===other.files&&t.input_sha256===other.input_sha256;
    const rule=other&&t.verifier===other.verifier&&t.verifier_sha256===other.verifier_sha256&&
      t.version_id===other.version_id&&t.version_sha256===other.version_sha256&&same(t.judge,other.judge);
    if(!input) changes.add('任务集或输入');
    if(!rule) changes.add('评分规则或版本');
    return sameDataset&&input&&rule;
  });
  if(!sameDataset||a.tasks.length!==b.tasks.length) changes.add('任务集或输入');
  if(a.draft.repetitions!==b.draft.repetitions) changes.add('重复次数');
  if(a.draft.concurrency!==b.draft.concurrency||!!a.draft.retry_undispatched!==!!b.draft.retry_undispatched||
    a.draft.require_approval!==b.draft.require_approval||a.tasks.some((t,i)=>t.require_approval!==b.tasks[i]?.require_approval))
    changes.add('并发、重试或审批策略');
  const budget=(m:ExperimentManifest)=>[m.budget.budget_policy_id,m.budget.concurrent_limit,m.budget.spend?.revision_id,
    m.budget.spend?.currency,m.budget.spend?.per_run_hold,m.budget.spend?.per_verification_hold,
    m.draft.max_runs,m.draft.max_spend,m.draft.estimate];
  if(!same(budget(a),budget(b))) changes.add('预算条件');
  const peers=new Map(b.candidates.map((c,i)=>[c.deployment_id,i]));
  const byDeployment=new Map<string,string[]>();
  if(a.candidates.length!==b.candidates.length||a.candidates.some(c=>!peers.has(c.deployment_id))) changes.add('候选部署');
  for(const c of a.candidates) {
    const i=peers.get(c.deployment_id);
    if(i===undefined) continue;
    const labels=candidateDifferences(c,b.candidates[i]!);
    byDeployment.set(c.deployment_id,labels);
    for(const label of labels) changes.add(label);
  }
  // Trial ordinals depend on candidate order and repetitions in each manifest.
  const faults=sampleIndex(a.draft.injections),prior=sampleIndex(b.draft.injections);
  if(faults.size!==prior.size) changes.add('故障样本或注入位置');
  if(a.eligible!==b.eligible||a.trials.length!==b.trials.length) changes.add('可执行范围');
  let paired=0;
  const changed:{now:ReportTrial;before:ReportTrial}[]=[];
  for(const t of a.trials) {
    const id=a.candidates[t.candidate-1]!.deployment_id;
    const i=peers.get(id);
    const peer=i===undefined||t.repetition>b.draft.repetitions?undefined:
      b.trials[((t.task-1)*b.candidates.length+i)*b.draft.repetitions+t.repetition-1];
    if(!peer||!same([...peer.issues].sort(),[...t.issues].sort())) {
      changes.add('可执行范围');
      const labels=byDeployment.get(id);
      if(labels&&!labels.includes('可执行范围')) labels.push('可执行范围');
    }
    if(faults.get(t.ordinal)!==(peer&&prior.get(peer.ordinal))) {
      changes.add('故障样本或注入位置');
      continue;
    }
    if(!peer||!comparable[t.task-1]) continue;
    const now=current.report.items[t.ordinal-1]!,before=reference.report.items[peer.ordinal-1]!;
    paired++;
    if(now.first!==before.first||now.final!==before.final||now.delivery!==before.delivery) changed.push({now,before});
  }
  return {changes:[...changes],byDeployment,sameDataset,paired,changed};
}

function Metrics({title,sample}:{title:string;sample:Sample}) {
  const {report:r,manifest:m}=sample;
  const {summary:s,usage:u}=r;
  const known=u.grading.combined_amount;
  return <tr>
    <th scope="row">{title}<br/>{purposes[m.draft.purpose]} · v{m.dataset.version}<br/>{new Date(u.as_of).toLocaleString()}</th>
    <td>{s.first.passed} / {s.first.valid}</td><td>{s.final.passed} / {s.final.valid}</td>
    <td>{s.final.delivered} / {s.final.planned}</td><td>{s.final.valid} / {s.final.planned}</td>
    <td>{s.retries} / {s.assisted} / {s.reviewed}</td><td>{known===null?'未知':known+' '+u.currency}</td>
  </tr>;
}

function Comparison({current,reference}:{current:Props;reference:Sample}) {
  const {changes,byDeployment:conditions,sameDataset,paired,changed}=differences(current,reference);
  const [limit,show]=useState(10);
  const byDeployment=(s:Sample)=>new Map(s.manifest.candidates.map((c,i)=>[c.deployment_id,
    {name:c.pin?.name??c.deployment_id,model:c.pin?.model,score:s.report.summary.candidates[i]!.final}]));
  const a=byDeployment(current),b=byDeployment(reference);
  const ids=[...new Set([...a.keys(),...b.keys()])];
  function describe(v:ReturnType<typeof a.get>) {
    return v?<>{v.name} · {v.model??'未固定模型'}<br/>通过 {v.score.passed} / {v.score.valid} · 交付 {v.score.delivered} / {v.score.planned}</>:'未参与';
  }
  return <>
    <p>历史实验 · {reference.manifest.draft.experiment_id} · {reference.manifest.dataset.name}</p>
    {changes.length>0?<p role="status">条件差异 · {changes.join('、')}。请分别解读两份结果。</p>:
      <p>未发现已核对条件的差异。模型输出仍可能不同。</p>}
    {[current,reference].some(s=>!['cancelled','finished'].includes(s.report.progress.state)||
      s.report.items.some(t=>t.final==='grading'||t.final==='pending'))&&<p>部分试验尚未结束，统计可能变化。</p>}
    <table aria-label="历史实验结果对比">
      <thead><tr><th>实验与采样时间</th><th>首次通过 / 有效</th><th>最终通过 / 有效</th><th>交付 / 计划</th>
        <th>有效 / 计划</th><th>重试 / 审批或回答 / 人审项数</th><th>已结算</th></tr></thead>
      <tbody><Metrics title="当前" sample={current}/><Metrics title="历史" sample={reference}/></tbody>
    </table>
    <p>已结算仅含有账单的执行与评分费用。不同币种分别展示，未结算和未知费用未计入。</p>
    <table aria-label="按部署对比候选">
      <thead><tr><th>部署 ID</th><th>当前实验</th><th>历史实验</th></tr></thead>
      <tbody>{ids.map(id=><tr key={id}><th scope="row">{id}
        {!!conditions.get(id)?.length&&<><br/>{conditions.get(id)!.join('、')}</>}
      </th><td>{describe(a.get(id))}</td><td>{describe(b.get(id))}</td></tr>)}</tbody>
    </table>
    {!sameDataset?<p>任务集版本不同，未逐项配对。</p>:<>
      <p role="status">已配对 {paired} 项，结果变化 {changed.length} 项。当前未配对 {current.report.items.length-paired} 项，历史未配对 {reference.report.items.length-paired} 项。</p>
      <p>按相同任务、部署和重复序号配对，跳过输入、评分规则或故障注入位置不同的项。仅列出首次、最终结果或交付状态有变化的试验。</p>
      {changed.length>0&&<table aria-label="历史试验结果变化">
        <thead><tr><th>任务 / 当前候选 / 重复</th><th>历史结果</th><th>当前结果</th></tr></thead>
        <tbody>{changed.slice(0,limit).map(({now,before})=>{
          const candidate=current.manifest.candidates[now.candidate-1]!;
          return <tr key={now.trial_id}>
            <th scope="row">{current.manifest.tasks[now.task-1]!.id??now.task} / {now.candidate} · {candidate.pin?.name??candidate.deployment_id} / {now.repetition}</th>
            <td>历史 #{before.ordinal}<br/>{current.describeTrial(before)}</td>
            <td><button type="button" onClick={()=>current.openTrial(now.ordinal)}>打开当前试验 {now.ordinal}</button><br/>{current.describeTrial(now)}</td>
          </tr>;
        })}</tbody>
      </table>}
      {limit<changed.length&&<button type="button" onClick={()=>show(limit+10)}>显示更多变化（剩余 {changed.length-limit} 项）</button>}
    </>}
  </>;
}

export function HistoricalComparison(current:Props) {
  const {manifest:m,projectId,denied,errorMessage}=current;
  const [page,setPage]=useState<ExperimentPage>();
  const [loaded,setReference]=useState<Sample>();
  const removed=useReportRemoved('experiment',loaded?.manifest.draft.experiment_id);
  const reference=removed?undefined:loaded;
  const [busy,setBusy]=useState(false);
  const [error,fail]=useState('');
  const options=page?.items.filter(i=>i.id!==m.draft.experiment_id&&
    (i.purpose==='reliability')===(m.draft.purpose==='reliability'));
  async function read(choice:string|null|Item) {
    setBusy(true);fail('');setReference(undefined);
    try {
      const result=await window.harniqo.experiment(choice && typeof choice==='object'
        ?{action:'reference',projectId,currentId:m.draft.experiment_id,id:choice.id,sha256:choice.sha256}
        :{action:'list',projectId,cursor:choice});
      if(!result.ok) {
        if(result.error==='access_denied'||result.error==='sign_in_required') {denied();return;}
        fail(result.error==='history_not_found'?'历史报告已清理或当前账号无权查看。':errorMessage(result.error));
      } else if('page' in result) setPage(result.page);
      else if('reference' in result) setReference(result.reference);
      else throw Error();
    } catch {fail('历史实验读取失败，请重试。');}
    finally {setBusy(false);}
  }
  return <section>
    {removed&&<p role="status">已清理历史对比中的实验报告。</p>}
    <button type="button" disabled={busy} onClick={()=>{if(page){setPage(undefined);setReference(undefined);fail('');}else void read(null);}}>
      {page?'收起历史对比':'对比历史实验'}</button>
    {page&&<>
      <p>选择同项目实验。可靠性实验单独对比。</p>
      {!options?.length&&<p>本页没有可选实验。</p>}
      <div className="actions">
        {options?.map(item=><button key={item.id} type="button" disabled={busy}
          aria-pressed={item.id===reference?.manifest.draft.experiment_id} onClick={()=>void read(item)}>
          {new Date(item.created_at).toLocaleString()} · {purposes[item.purpose]} · {item.eligible}/{item.planned} · {item.id}</button>)}
        {page.next_cursor&&<button type="button" disabled={busy} onClick={()=>void read(page.next_cursor)}>更早记录</button>}
        <button type="button" disabled={busy} onClick={()=>void read(null)}>返回最新记录</button>
      </div>
    </>}
    {busy&&<p role="status">正在读取历史实验…</p>}
    {error&&<p role="alert">{error}</p>}
    {reference&&<Comparison key={reference.manifest.sha256} current={current} reference={reference}/>}
  </section>;
}

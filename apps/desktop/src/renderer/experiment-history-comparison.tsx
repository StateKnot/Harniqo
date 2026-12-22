import {useReportRemoved} from './report-removal';
import {sampleIndex} from './reliability';
import {useState} from 'react';
import type {ExperimentManifest,ExperimentPage,ExperimentReport} from '@harniqo/client/runtime';

type Sample={manifest:ExperimentManifest;report:ExperimentReport};
type Props=Sample & {projectId:string;denied:()=>void;errorMessage:(code:string)=>string};
type Item=ExperimentPage['items'][number];
const purposes={baseline:'正式基线',exploratory:'探索实验',reliability:'可靠性实验'};

function differences(a:ExperimentManifest,b:ExperimentManifest) {
  const changes:string[]=[];
  if(a.draft.purpose!==b.draft.purpose) changes.push('实验用途');
  if(JSON.stringify([...sampleIndex(a.draft.injections)])!==JSON.stringify([...sampleIndex(b.draft.injections)])) changes.push('故障样本或注入位置');
  if(a.platform_epoch!==b.platform_epoch) changes.push('平台版本');
  if(a.dataset.sha256!==b.dataset.sha256||a.tasks.length!==b.tasks.length||
    a.tasks.some((t,i)=>t.input_sha256!==b.tasks[i]?.input_sha256)) changes.push('任务集或输入');
  if(a.tasks.some((t,i)=>{
    const other=b.tasks[i];
    return !other||t.verifier!==other.verifier||t.verifier_sha256!==other.verifier_sha256||
      t.version_id!==other.version_id||t.version_sha256!==other.version_sha256||
      t.judge?.verifier_sha256!==other.judge?.verifier_sha256||t.judge?.version_id!==other.judge?.version_id||
      t.judge?.profile_id!==other.judge?.profile_id||t.judge?.model!==other.judge?.model;
  })) changes.push('评分规则或版本');
  if(a.draft.repetitions!==b.draft.repetitions) changes.push('重复次数');
  if(a.draft.concurrency!==b.draft.concurrency||!!a.draft.retry_undispatched!==!!b.draft.retry_undispatched||
    a.draft.require_approval!==b.draft.require_approval) changes.push('并发、重试或审批策略');
  if(a.budget.budget_policy_id!==b.budget.budget_policy_id||a.budget.spend?.revision_id!==b.budget.spend?.revision_id||
    a.draft.max_runs!==b.draft.max_runs||a.draft.max_spend!==b.draft.max_spend) changes.push('预算条件');
  const peers=new Map(b.candidates.map(c=>[c.deployment_id,c]));
  if(a.candidates.length!==b.candidates.length||a.candidates.some(c=>!peers.has(c.deployment_id))) changes.push('候选部署');
  if(a.candidates.some(c=>{
    const p=c.pin,q=peers.get(c.deployment_id)?.pin;
    return p?.configuration_sha256!==q?.configuration_sha256||p?.configuration_revision_id!==q?.configuration_revision_id||
      p?.deployment_revision_id!==q?.deployment_revision_id||p?.release_id!==q?.release_id||p?.integration_mode!==q?.integration_mode||
      p?.environment_sha256!==q?.environment_sha256||p?.parameters_sha256!==q?.parameters_sha256||p?.network_sha256!==q?.network_sha256||
      p?.image_digest!==q?.image_digest||p?.model!==q?.model||p?.endpoint_ref!==q?.endpoint_ref;
  })) changes.push('执行配置、模型或环境');
  if(a.eligible!==b.eligible||a.trials.some(t=>{
    const i=b.candidates.findIndex(c=>c.deployment_id===a.candidates[t.candidate-1]!.deployment_id);
    const peer=b.trials[((t.task-1)*b.candidates.length+i)*b.draft.repetitions+t.repetition-1];
    return !peer||!!peer.issues.length!==!!t.issues.length;
  })) changes.push('可执行范围');
  return changes;
}

function Metrics({title,sample}:{title:string;sample:Sample}) {
  const {report:r,manifest:m}=sample;
  const {summary:s,usage:u}=r;
  const known=u.grading.combined_amount;
  return <tr>
    <th scope="row">{title}<br/>{purposes[m.draft.purpose]} · v{m.dataset.version}<br/>{new Date(u.as_of).toLocaleString()}</th>
    <td>{s.first.passed} / {s.first.valid}</td><td>{s.final.passed} / {s.final.valid}</td>
    <td>{s.final.delivered} / {s.final.planned}</td><td>{s.final.valid} / {s.final.planned}</td>
    <td>{s.retries} / {s.assisted}</td><td>{known===null?'未知':known+' '+u.currency}</td>
  </tr>;
}

function Comparison({current,reference}:{current:Sample;reference:Sample}) {
  const changes=differences(current.manifest,reference.manifest);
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
        <th>有效 / 计划</th><th>重试 / 人工介入项数</th><th>已结算</th></tr></thead>
      <tbody><Metrics title="当前" sample={current}/><Metrics title="历史" sample={reference}/></tbody>
    </table>
    <p>已结算仅含有账单的执行与评分费用。不同币种分别展示，未结算和未知费用未计入。</p>
    <table aria-label="按部署对比候选">
      <thead><tr><th>部署 ID</th><th>当前实验</th><th>历史实验</th></tr></thead>
      <tbody>{ids.map(id=><tr key={id}><th scope="row">{id}</th><td>{describe(a.get(id))}</td><td>{describe(b.get(id))}</td></tr>)}</tbody>
    </table>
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
    {reference&&<Comparison current={current} reference={reference}/>}
  </section>;
}

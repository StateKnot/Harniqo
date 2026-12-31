import { Fragment } from 'react';
import { isHarness, harnessLabel } from '@harniqo/client/harness-id';
import type { ComparisonCandidate, ExperimentReport, TrialIssue, TrialOutcome } from '@harniqo/client/runtime';
import type { LocalReport } from '@harniqo/client/experiment-reader';

type Measure=ExperimentReport['summary']['final'];
export const trialIssues:Record<TrialIssue,string>={
  configuration:'执行配置不可用',draining:'暂停接收任务',capability:'缺少必需能力',files:'文件读写能力不足',
  approval:'不能执行审批',release:'发布阶段不匹配',verifier:'评分版本尚未核验',budget_policy:'预算策略不匹配',
};
export const labels:Record<TrialOutcome,string>={
  passed:'评分通过',task_failed:'任务未通过',verifier_error:'评分异常',infrastructure_error:'启动或基础设施异常',
  execution_error:'运行异常',skipped:'跳过（准入失败）',incompatible:'不兼容',cancelled:'已取消',
  unknown:'状态未知',missing:'缺少评分',pending:'尚未完成',grading:'等待评分',
};
export const grades={passed:'通过',failed:'未通过',pending:'等待评分',running:'评分中',verifier_error:'评分异常'};
// A raw success is provisional until the primary archive appears in this snapshot.
export function primaryGrade(state:keyof typeof grades,archived:boolean) {
  if(state==='running'||state==='pending') return grades[state];
  if(!archived) return grades[state]+' · 未归档，不计分';
  if(state==='verifier_error') return '评分异常 · 不计分';
  return grades[state]+(state==='passed'?' · 1 分':' · 0 分');
}
export const delivery={verified:'交付已核验',unavailable:'交付内容缺失或损坏',unknown:'交付未确认',not_passed:'未计入交付'};
const pct=new Intl.NumberFormat('zh-CN',{style:'percent',maximumFractionDigits:2});
const ratio=(a:number,b:number)=>b?a+' / '+b+' · '+pct.format(a/b):'无有效样本（0 / 0）';

function Rates({name,value:v,onMixed}:{name:string;value:Measure;onMixed:(()=>void)|undefined}) {
  return <tr><th scope="row">{name}</th><td>{ratio(v.passed,v.valid)}</td><td>{ratio(v.delivered,v.planned)}</td>
    <td>{ratio(v.valid,v.planned)}</td><td>{v.repeated?v.mixed+' / '+v.repeated:'重复样本不足'}
      {v.mixed>0&&onMixed&&<> · <button type="button" onClick={onMixed} aria-label={name+' · 查看分歧组'}>查看分歧组</button></>}</td></tr>;
}

export function ResultRates({summary:s,name:candidateName,showCandidate}:{
  summary:ExperimentReport['summary'];name:(index:number)=>string;
  showCandidate?:(index:number,field:'mixedFirst'|'mixedFinal')=>void;
}) {
  return (
    <table aria-label="首次与最终结果"><thead><tr><th>样本</th><th>有效评分成功率</th><th>全部计划交付率</th><th>有效评分覆盖率</th><th>重复结果波动</th></tr></thead>
      <tbody>
        <Rates name="全部 · 首次" value={s.first} onMixed={showCandidate&&(()=>showCandidate(0,'mixedFirst'))}/>
        <Rates name="全部 · 最终" value={s.final} onMixed={showCandidate&&(()=>showCandidate(0,'mixedFinal'))}/>
        {s.candidates.map(c=><Fragment key={c.candidate}>
          <Rates name={candidateName(c.candidate)+' · 首次'} value={c.first} onMixed={showCandidate&&(()=>showCandidate(c.candidate,'mixedFirst'))}/>
          <Rates name={candidateName(c.candidate)+' · 最终'} value={c.final} onMixed={showCandidate&&(()=>showCandidate(c.candidate,'mixedFinal'))}/>
        </Fragment>)}
      </tbody>
    </table>
  );
}


export function conditionName(pin:LocalReport['candidates'][number]|ComparisonCandidate) {
  if(!pin) return '未固定';
  const harness=isHarness(pin.harness)?harnessLabel(pin.harness):pin.harness==='other'?'其他 Harness':pin.harness;
  return 'name' in pin?pin.name+' · '+harness:harness;
}

type Conditions =
  | {pins:(ComparisonCandidate|null)[];redacted?:false}
  | {pins:LocalReport['candidates'];redacted:true};

// Group complete values within one snapshot. Never infer an endpoint from
// the model label, environment or network policy of a redacted candidate.
export function CandidateConditions({pins,redacted}:Conditions) {
  if(pins.length<2) return null;
  function groups(label:string,values:(string|undefined)[],unavailable?:string) {
    const keys=[...new Set(values.filter(v=>v!==undefined))];
    const summary=unavailable??(label+(keys.length?' '+keys.length+' 组':'未知'));
    return {label,summary,count:keys.length,at:(i:number)=>values[i]===undefined?'未知':'第 '+(keys.indexOf(values[i]!)+1)+' 组'};
  }
  const columns=[
    groups('计划模型',pins.map(p=>p&&'model' in p?p.model:p?.model_sha256)),
    groups('端点引用',pins.map(p=>p&&'endpoint_ref' in p?p.endpoint_ref:undefined),redacted?'端点未导出':undefined),
    groups('推理参数',pins.map(p=>p?.parameters_sha256)),
    groups('环境',pins.map(p=>p?.environment_sha256)),
    groups('网络策略',pins.map(p=>p?.network_sha256)),
  ];
  const unknown=pins.filter(p=>!p).length;
  const different=columns.some(g=>g.count>1);
  const splitEndpoints=!redacted && pins.some(p=>p && pins.some(q=>q && q.model===p.model && q.endpoint_ref!==p.endpoint_ref));
  return <div className="candidate-conditions">
    <details>
      <summary>{columns.map(g=>g.summary).join(' · ')}
        {unknown>0&&' · 未固定配置 '+unknown+' 个'}</summary>
      <table aria-label="候选计划条件">
        <thead><tr><th scope="col">候选</th>{columns.map(g=><th scope="col" key={g.label}>{g.label}</th>)}</tr></thead>
        <tbody>{pins.map((p,i)=><tr key={i}>
          <th scope="row">{i+1} · <bdi>{conditionName(p)}</bdi></th>
          {columns.map(g=><td key={g.label}>{g.at(i)}</td>)}
        </tr>)}</tbody>
      </table>
      <p>每列按清单单独分组，组号仅在本列内可比。计划配置不能证明上游实际使用的模型和参数。</p>
    </details>
    {redacted&&<p>脱敏报告无法核对端点，请在原实验中查看端点引用分组。</p>}
    {splitEndpoints&&<p>同名模型使用了不同的端点引用，请核对对应部署的模型路由。</p>}
    {different&&<p>候选的运行条件不同，结果差异不能仅归因于 Harness。</p>}
  </div>;
}

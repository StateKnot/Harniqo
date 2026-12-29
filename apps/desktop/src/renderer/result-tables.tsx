import { Fragment } from 'react';
import type { ComparisonCandidate, ExperimentReport, TrialOutcome } from '@harniqo/client/runtime';
import type { LocalReport } from '@harniqo/client/experiment-reader';

type Measure=ExperimentReport['summary']['final'];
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

type Pin=ComparisonCandidate|LocalReport['candidates'][number];

// Compare the full values within one snapshot, never a display prefix or
// a clear model ID against a digest from another report.
export function CandidateConditions({pins}:{pins:Pin[]}) {
  if(pins.length<2) return null;
  function groups(values:(string|undefined)[]) {
    const keys=[...new Set(values.filter(v=>v!==undefined))];
    return {count:keys.length,at:(i:number)=>values[i]===undefined?'未知':'第 '+(keys.indexOf(values[i]!)+1)+' 组'};
  }
  const models=groups(pins.map(p=>p&&'model' in p?p.model:p?.model_sha256));
  const parameters=groups(pins.map(p=>p?.parameters_sha256));
  const environments=groups(pins.map(p=>p?.environment_sha256));
  const unknown=pins.filter(p=>!p).length;
  const different=[models,parameters,environments].some(g=>g.count>1);
  return <div className="candidate-conditions">
    <details>
      <summary>计划模型 {models.count} 组 · 推理参数 {parameters.count} 组 · 环境 {environments.count} 组
        {unknown>0&&' · 未固定配置 '+unknown+' 个'}</summary>
      <table aria-label="候选计划条件">
        <thead><tr><th>候选</th><th>计划模型</th><th>推理参数</th><th>环境</th></tr></thead>
        <tbody>{pins.map((p,i)=><tr key={i}>
          <th scope="row">{i+1} · <bdi>{p?.harness??'未固定'}</bdi></th>
          <td>{models.at(i)}</td><td>{parameters.at(i)}</td><td>{environments.at(i)}</td>
        </tr>)}</tbody>
      </table>
      <p>每列单独按清单分组。组号仅在本表同一列内可比。计划模型和参数不能证明上游实际使用的配置。</p>
    </details>
    {different&&<p>候选的运行条件不同，结果差异不能仅归因于 Harness。</p>}
  </div>;
}

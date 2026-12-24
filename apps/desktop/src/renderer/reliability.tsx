import type {FaultPoint,FaultSamples,FaultObservation,ExperimentReport} from '@harniqo/client/runtime';

export const faultLabels:Record<FaultPoint,string>={
  agent_execution:'Agent 执行中断',
  runner_pre_dispatch:'Runner 下发前中断与重试',
  runner_after_start:'Runner 启动后失联与核对',
  verifier_execution:'独立评分器异常',
  run_cancel:'已受理运行取消',
};
const points=Object.keys(faultLabels) as FaultPoint[];
export const observationLabels:Record<FaultObservation['observation'],string>={
  observed:'已观察到',pending:'待观察',not_observed:'未观察到',unavailable:'证据不足',
};
export type SampleText=Partial<Record<FaultPoint,string>>;

export function parseSamples(text:SampleText,count:number,retry:boolean) {
  const injections:FaultSamples={};
  const taken=new Set<number>();
  for(const key of points) {
    const entry=text[key]?.trim();
    if(!entry) continue;
    if(key==='runner_pre_dispatch'&&!retry) return {error:'下发前中断样本需要启用确认未下发时自动重试。'};
    const values=entry.split(/[\s,，]+/).map(v=>/^[1-9]\d{0,3}$/.test(v)?Number(v):0);
    for(const n of values) {
      if(!n||n>count) return {error:count?'请输入 1 到 '+count+' 之间的试验序号。':'请先选择候选并填写重复次数。'};
      if(taken.has(n)) return {error:'试验 '+n+' 已标记，请为每项试验只指定一个位置。'};
      taken.add(n);
    }
    injections[key]=values.sort((a,b)=>a-b);
  }
  return taken.size?{injections}:{error:'请标记至少一项可靠性样本。'};
}

export function sampleIndex(groups:FaultSamples|undefined) {
  const index=new Map<number,FaultPoint>();
  for(const point of points) for(const n of groups?.[point]??[]) index.set(n,point);
  return index;
}

export function SampleEditor({value,edit,error,count,width,repetitions}:{value:SampleText;edit:(v:SampleText)=>void;
  error:string|undefined;count:number;width:number;repetitions:number}) {
  return <fieldset className="experiment-samples">
    <legend>故障注入计划</legend>
    <p>按任务、候选、重复的顺序编号，共 {count} 项。输入试验序号，用逗号分隔。每项只标记一个位置。</p>
    <p>标记用于核对结果。故障由验收人员在隔离环境施加，保存计划不会干预运行。</p>
    {points.map(point=>{
      const samples=value[point]?.trim().split(/[\s,，]+/).map(Number)??[];
      return <label key={point}>{faultLabels[point]}
        <input aria-label={faultLabels[point]} placeholder="留空表示不注入" maxLength={20480} value={value[point]??''}
          onChange={e=>edit({...value,[point]:e.currentTarget.value})}/>
        {samples.filter(n=>n>=1&&n<=count&&Number.isInteger(n)).slice(0,5).map((n,i)=>
          <small key={i}>#{n} · 任务 {Math.floor((n-1)/width)+1} / 候选 {Math.floor((n-1)%width/repetitions)+1} / 重复 {(n-1)%repetitions+1}　</small>)}
      </label>;
    })}
    {error&&<p role="alert">{error}</p>}
  </fieldset>;
}

export function ReliabilityResults({report}:{report:ExperimentReport}) {
  const samples=report.reliability??[];
  return <section>
    <h4>可靠性实验 · 单独统计</h4>
    {!samples.length?<p>旧清单没有标记故障样本，不能作为可靠性验收证据。</p>:<>
      <p>共标记 {samples.length} 项，未标记 {report.items.length-samples.length} 项。观察结果来自运行与评分记录，仍需核对注入记录。此实验不参与自然运行比较。</p>
      <table aria-label="故障样本观察结果">
        <thead><tr><th>注入位置</th>{Object.values(observationLabels).map(v=><th key={v}>{v}</th>)}</tr></thead>
        <tbody>{points.map(p=><tr key={p}><th scope="row">{faultLabels[p]}</th>
          {Object.keys(observationLabels).map(k=><td key={k}>{samples.filter(s=>s.point===p&&s.observation===k).length}</td>)}</tr>)}</tbody>
      </table>
    </>}
  </section>;
}

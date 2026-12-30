import {useEffect,useState} from 'react';
import type {ComparisonPlan,ExperimentManifest,WorkspaceAvailability} from '@harniqo/client/runtime';
import {workspaceDemand,workspaceShortfall} from '../shared/workspace-demand';

type Props={plan:ExperimentManifest;deploymentId?:never;comparisonId?:never}|
  {plan:ComparisonPlan;deploymentId:string;comparisonId?:string};
type Snapshot={plan:Props['plan'];availability:WorkspaceAvailability|undefined;time:string};

export function WorkspaceReadiness({plan,deploymentId,comparisonId}:Props) {
  const needs=workspaceDemand(plan);
  const [snapshot,setSnapshot]=useState<Snapshot>();
  const [refresh,setRefresh]=useState(0);
  const active=needs.length>0;
  useEffect(()=>{
    if(!active) return;
    let current=true;
    const read=async()=>{
      const result='snapshot_sha256' in plan
        ? await window.harniqo.comparison(deploymentId!,{action:'availability',
            ...(comparisonId?{id:comparisonId}:{}),sha256:plan.snapshot_sha256})
        : await window.harniqo.experiment({action:'availability',projectId:plan.dataset.project_id,
            id:plan.draft.experiment_id,sha256:plan.sha256});
      if(result.ok && 'availability' in result) return result.availability;
    };
    void read().catch(()=>undefined).then(availability=>{
      if(current) setSnapshot({plan,availability,time:new Date().toLocaleTimeString()});
    });
    return ()=>{current=false;};
  },[plan,deploymentId,comparisonId,active,refresh]);
  if(!active) return null;
  const data=snapshot?.plan===plan?snapshot:undefined;
  const items=data?.availability?.items;
  return <section className="workspace-readiness" aria-label="独立工作区预检">
    <header><strong>独立工作区</strong>
      <button type="button" disabled={!data} onClick={()=>{setSnapshot(undefined);setRefresh(n=>n+1);}}>刷新可用量</button>
    </header>
    {!data?<p role="status">正在核对各部署的可用实例…</p>:!items?
      <p role="status">暂时无法读取可用量。请检查平台版本、连接和项目权限后刷新。</p>:<>
      <ul>{needs.map(({pin,total,files})=>{
        const item=items.find(row=>row.session_id===pin.session_id);
        const gap=item?.mode==='dedicated'?workspaceShortfall({total,files},item):undefined;
        return <li key={pin.session_id} data-deployment={pin.deployment_id} data-mode={item?.mode}
          data-ready={item?.mode==='dedicated'?item.ready:undefined}>
          <bdi>{pin.name}</bdi> · 需要 {total} 个{files>0&&`（含文件任务 ${files} 个）`}
          {item?.mode==='managed'?' · 按需创建，派发时核对资源':item?.mode==='dedicated'?<>
            {' · 已就绪 '}{item.ready} 个{files>0&&`（支持文件 ${item.files_ready} 个）`}
            {!!gap?.minimum&&<strong> · 至少还需 {gap.minimum} 个{gap.files>0&&`，其中 ${gap.files} 个须支持文件`}</strong>}
          </>:<strong> · 当前配置不可用，请重新预检</strong>}
        </li>;
      })}</ul>
      <small>{data.time} 查询。每次执行使用独立工作区，预检不预留。数量不足时请管理员补充实例或检查连接器。</small>
    </>}
  </section>;
}

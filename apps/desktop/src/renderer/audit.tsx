import { useEffect, useState } from 'react';
import type { AuditEvent, AuditPage, AuditValues } from '@harniqo/client/runtime';

const resources:Record<AuditEvent['kind'],string> = {
  identity:'登录身份', organization_role:'组织角色', project_access:'项目权限', invitation:'邀请',
  deployment:'部署配置', admission:'部署接单策略', option:'配置选项', template:'项目配置模板',
  rollout:'部署升级', mcp_installation:'MCP 安装', mcp_grant:'MCP 个人授权', model_credential:'模型凭据引用',
  mcp_credential:'MCP 凭据版本', budget_access:'预算管理授权', retention_access:'保留策略授权',
  quota:'配额策略', retention:'保留策略',
};
const fields:Record<keyof AuditValues,string> = {
  enabled:'启用', can_read:'读取', can_submit:'下发', can_manage_deployments:'部署管理', can_approve:'审批',
  revoked:'已撤销', draft_option_id:'草稿选项', published_deployment_revision_id:'发布版本',
  deployment_id:'部署', option_id:'配置选项', installation_id:'MCP 安装', principal_id:'成员',
  recipient:'受邀人', deployment_revision_id:'部署版本', revision:'修订', secret_version:'凭据版本',
  authority:'组织角色', mode:'接单状态', state:'状态', roles:'授予角色',
};
const values:Record<string,string> = {
  owner:'所有者',admin:'管理员',member:'成员',maintainer:'项目管理',operator:'操作',approver:'审批',viewer:'查看',
  accepting:'接单',draining:'排空中',pending:'待接受',accepted:'已接受',revoked:'已撤销',
  awaiting_data:'等待数据核对',preparing:'准备中',completed:'已完成',cancelled:'已取消',
};
function display(value:AuditValues[keyof AuditValues]) {
  if (value===undefined) return '无';
  if (typeof value==='boolean') return value?'是':'否';
  if (Array.isArray(value)) return value.map(role=>values[role]).join('、');
  return values[value] ?? String(value);
}

function Change({item}:{item:AuditEvent}) {
  const keys=(Object.keys(fields) as (keyof AuditValues)[]).filter(key=>
    item.before?.[key]!==undefined || item.after?.[key]!==undefined);
  const actor=item.source==='member'?item.actor_id:item.source==='operator'?'部署运维账号':'平台服务';
  return <article>
    <strong>{resources[item.kind]} · {item.before ? item.after ? '修改' : '移除' : '新增'}</strong>
    <time dateTime={item.recorded_at}>{new Date(item.recorded_at).toLocaleString()}</time>
    <p>操作人　<code>{actor}</code></p>
    <p>变更对象　<code>{item.target_id}</code></p>
    <dl>{keys.map(key=>{
      const from=display(item.before?.[key]), to=display(item.after?.[key]);
      return <div key={key}><dt>{fields[key]}</dt><dd>{from===to?to:from+' → '+to}</dd></div>;
    })}</dl>
    <small>记录编号　<code>{item.id}</code></small>
  </article>;
}

function Changes({projectId}:{projectId:string|null}) {
  const [query,setQuery]=useState<{after?:string}>({});
  const [page,setPage]=useState<AuditPage>();
  const [error,setError]=useState('');
  useEffect(()=>{
    let active=true;
    void window.harniqo.readAudit({project_id:projectId,...query}).then(result=>{
      if (!active) return;
      if (result.ok) setPage(result.page);
      else setError(result.error==='access_denied'?'当前账号没有查看此范围审计记录的权限。':'无法读取变更记录，请刷新。');
    }).catch(()=>{if(active) setError('无法连接平台，请刷新。');});
    return ()=>{active=false;};
  },[projectId,query]);
  function load(next:{after?:string}) {
    setError('');
    setPage(undefined);
    setQuery(next);
  }
  return <>
    <p>{projectId?'项目 '+projectId:'仅列组织级变更。项目记录请在对应项目的部署管理中查看。'}</p>
    <button type="button" disabled={!page&&!error} onClick={()=>load({})}>查看最新记录</button>
    {error?<p role="alert">{error}</p>:!page?<p role="status">正在读取变更记录…</p>:<>
      {!page.items.length && <p>暂无变更记录。</p>}
      {page.items.map(item=><Change key={item.id} item={item}/>)}
      {page.next && <button type="button" onClick={()=>load({after:page.next!})}>查看更早的记录</button>}
    </>}
  </>;
}

export function AuditTrail({projectId}:{projectId:string|null}) {
  const [open,setOpen]=useState(false);
  return <details className="audit-trail" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{projectId?'项目变更审计':'组织变更审计'}</summary>
    {open && <Changes key={projectId} projectId={projectId}/>}
  </details>;
}

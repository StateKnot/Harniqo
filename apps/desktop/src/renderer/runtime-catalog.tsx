import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { canAuthorizeMcp, REQUIREMENTS, type HarnessDeployment, type RequiredCapability, type RuntimeRelease,
  type SessionCapabilities, type WorkspaceResult } from '../shared/interface';
import { PageButtons, usePages } from './directory-pages';

const names={
  new_session:'创建会话',event_history:'事件历史',reliable_stop:'可靠停止',artifacts:'产物',
  identity_attribution:'执行身份归属',native_resume:'原生续接',checkpoint_resume:'断点恢复',
  tool_approval:'工具审批',clarification:'澄清提问',files:'文件输入',branching:'会话分支',
  mcp_tools:'MCP 工具',workspace_memory:'工作区记忆',model_configuration:'模型配置',usage:'用量归属',strong_stop:'强停止',
};
const stages={stable:'目录稳定版',preview:'目录预览版',incompatible:'不兼容'};
const modes={managed_native:'受管原生',external_native:'外接原生',delegated_composition:'委派组合'};
const profiles={dedicated:'专用实例',workspace_vm:'工作区虚拟机',external:'外部执行'};
const guarantees={none:'无',request_acknowledged:'只确认请求',logical_turn:'停止当前轮次',process_tree:'进程树',workspace_vm:'工作区虚拟机'};
const states={supported:'登记支持',unsupported:'不支持',unknown:'未知'};
const unavailable=()=>({ok:false,error:'business_unavailable'} as const);
type Message=(code:string)=>string;

type Version = Pick<RuntimeRelease,'harness'|'harness_version'|'adapter_version'|'stage'|'integration_mode'|'profile'|'stop_guarantee'>;

export function VersionSummary({item}:{item:Version}) {
  return <><bdi>{item.harness} {item.harness_version}</bdi> · {stages[item.stage]} · {modes[item.integration_mode]} · {profiles[item.profile]}</>;
}

function Scope({item}:{item:Version}) {
  return <p>{item.integration_mode==='delegated_composition' && '委派组合不计入原生支持。'}
    模型与配置的正式支持范围请核对对应版本的发行说明。</p>;
}

export function CandidateVersion({item}:{item:Version}) {
  return <>
    <p><VersionSummary item={item}/></p>
    <p>Adapter {item.adapter_version} · 停止保证 · {guarantees[item.stop_guarantee]}</p>
    <Scope item={item}/>
  </>;
}

function Release({item,current}: {item:RuntimeRelease;current?:(key:RequiredCapability)=>string}) {
  return <details className="runtime-release">
    <summary><VersionSummary item={item}/></summary>
    <Scope item={item}/>
    <dl className="configuration-facts">
      <dt>Harness</dt><dd>{item.harness_release_id} · {item.license}<br/>{item.harness_source}</dd>
      <dt>Adapter</dt><dd>{item.adapter_version} · {item.adapter_release_id}<br/>{item.adapter_source}</dd>
      <dt>镜像</dt><dd>{item.image_digest}<br/>{item.image_source}</dd>
      <dt>配置 Schema</dt><dd>{item.configuration_schema}</dd>
      <dt>停止保证</dt><dd>{guarantees[item.stop_guarantee]}</dd>
    </dl>
    <table><thead><tr><th>能力</th><th>{current?'版本与本次任务':'版本登记'}</th><th>测试证据与限制</th></tr></thead>
      <tbody>{(Object.keys(item.features) as Array<keyof RuntimeRelease['features']>).map(key=>{
        const feature=item.features[key]!;
        const requirement=REQUIREMENTS.find(name=>name===key);
        return <tr key={key}><th scope="row">{names[key]}</th><td>{states[feature.status]}
          {current && requirement && <div>{current(requirement)}</div>}</td>
          <td>{feature.evidence_ids.map(id=>{
            const proof=item.evidence.find(record=>record.id===id)!;
            return <details key={id}><summary>{proof.suite} · {new Date(proof.tested_at).toLocaleDateString()}</summary>
              证据编号 {id}<br/>报告 SHA-256 {proof.report_sha256}</details>;
          })}{feature.limitations.map((text,i)=><div key={i}><bdi>{text}</bdi></div>)}
          {!feature.limitations.length && !feature.evidence_ids.length && '暂无证据'}</td></tr>;
      })}</tbody>
    </table>
  </details>;
}

export function RuntimeCatalog({message}:{message:Message}) {
  const [open,setOpen]=useState(false);
  const pages=usePages();
  const [result,setResult]=useState<Awaited<ReturnType<typeof window.harniqo.listRuntimeReleases>>>();
  useEffect(()=>{
    if (!open) return;
    let live=true;
    setResult(undefined);
    void window.harniqo.listRuntimeReleases(pages.cursor ?? undefined).catch(unavailable).then(value=>{
      if (live) setResult(value);
    });
    return ()=>{live=false;};
  },[open,pages.key]);
  return <section aria-label="运行时目录">
    <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>{open?'收起运行时目录':'查看运行时目录'}</button>
    {open && <div className="workbench-notice">
      <h3>运行时目录</h3>
      <p>目录列出平台登记的版本。可下发的实例及权限以当前项目的部署为准。</p>
      <button type="button" onClick={pages.reload}>刷新目录</button>
      {!result ? <p>正在读取发行包…</p> : !result.ok ? <p role="alert">{message(result.error)}</p> : <>
        {!result.releases.length && <p>平台尚未登记发行包，请联系管理员导入版本和测试报告。</p>}
        {result.releases.map(item=><Release key={item.id} item={item}/>)}
        <PageButtons pages={pages} next={result.nextCursor}/>
        <details className="runtime-release"><summary>查看配置 Schema · ConfigurationOption</summary>
          <pre>{result.schema}</pre></details>
      </>}
    </div>}
  </section>;
}

type Checks=WorkspaceResult<{capabilities:SessionCapabilities}>;
export function useTaskCapabilities(deployment:HarnessDeployment|undefined,hasFiles:boolean,chosen:RequiredCapability[]) {
  const [result,setResult]=useState<{target:HarnessDeployment;data:Checks}>();
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    setResult(undefined);
    if (!deployment) return;
    let live=true;
    void window.harniqo.readSessionCapabilities(deployment.id,deployment.sessionId).catch(unavailable).then(data=>{
      if (live) setResult({target:deployment,data});
    });
    return ()=>{live=false;};
  },[deployment,refresh]);
  const data=result && result.target===deployment ? result.data : undefined;
  const info=data?.ok ? data.capabilities : undefined;
  const release=info?.release;
  const mandatory=new Set<RequiredCapability>(['new_session',...(info?.required_capabilities ?? [])]);
  if (hasFiles) mandatory.add('files');
  const required=REQUIREMENTS.filter(key=>mandatory.has(key)||chosen.includes(key));
  const blocked=new Set(info?.disabled_by_policy ?? []);
  if (!info?.mcp) blocked.add('mcp_tools');
  if (info?.memory_policy !== 'workspace') blocked.add('workspace_memory');
  function unavailableCapability(key:RequiredCapability) {
    if (!release || release.stage==='incompatible' || blocked.has(key) || info?.missing.includes(key)) return true;
    if (key==='strong_stop') return release.integration_mode!=='managed_native'
      || release.features.reliable_stop.status!=='supported'
      || !((release.stop_guarantee==='process_tree' && release.profile==='dedicated')
        || (release.stop_guarantee==='workspace_vm' && release.profile==='workspace_vm'));
    return release.features[key]?.status!=='supported' || (key==='files' && !deployment?.canUpload);
  }
  const missing=required.filter(unavailableCapability);
  return {data,release,required,missing,mandatory,blocked,unavailableCapability,
    missingLabel:missing.map(key=>names[key]).join('、'),
    canAttach:!unavailableCapability('files'), nativeResume:!unavailableCapability('native_resume'),
    ready:!!info && missing.length===0,refresh:()=>{setResult(undefined);setRefresh(n=>n+1);}};
}

export function useCapabilities(deployment:HarnessDeployment|undefined,hasFiles:boolean) {
  const [chosen,setChosen]=useState<RequiredCapability[]>([]);
  const checks=useTaskCapabilities(deployment,hasFiles,chosen);
  const [consent,setConsent]=useState<{target:HarnessDeployment;installation:string;busy:boolean;text:string}>();
  // Only one browser flow may run. Other sessions can still submit unless
  // they use the same installation or their capabilities are not yet known.
  function affected(target:HarnessDeployment,installation:string) {
    return deployment?.sessionId===target.sessionId || !checks.data?.ok
      || !!checks.data.capabilities.mcp?.some(pin=>pin.installation_id===installation);
  }
  const currentScope=useRef(affected);
  useLayoutEffect(()=>{ currentScope.current=affected; });
  const authorizing=!!consent?.busy;
  const busy=authorizing && affected(consent.target,consent.installation);
  async function changeConsent(installation:string,grant:string|null) {
    if(!deployment || authorizing) return;
    setConsent({target:deployment,installation,busy:true,text:grant ? '正在撤销授权…' : '请在系统浏览器中完成授权。'});
    const result=await window.harniqo.changeMcpAuthorization(deployment.id,deployment.sessionId,installation,grant)
      .catch(()=>({ok:false as const,error:'unavailable'}));
    const text=result.ok ? result.status==='authorized' ? '授权已保存，请核对指令后下发。'
      : result.status==='cleanup_pending' ? '已停止此授权的调用，上游凭据正在清理。' : '个人授权已撤销。'
      : result.error==='mcp_consent_cancelled' ? '未完成授权，可重新发起。'
      : '未能确认授权变更，已重新查询。请核对当前状态。';
    setConsent({target:deployment,installation,busy:false,text});
    if (currentScope.current(deployment,installation)) checks.refresh();
  }
  return {...checks,chosen,setChosen,busy,authorizing,changeConsent,
    consentMessage:consent && consent.target.sessionId===deployment?.sessionId ? consent.text : undefined,
    ready:!busy && checks.ready,
    refresh:()=>{if (!authorizing) setConsent(undefined);checks.refresh();}};
}

export function CapabilityChecks({checks,disabled,message}:{
  checks:ReturnType<typeof useCapabilities>;disabled:boolean;message:Message;
}) {
  const {data,release,required,missing,mandatory,blocked,setChosen}=checks;
  const grants=data?.ok ? data.capabilities.mcp_authorizations : undefined;
  const canAuthorize=data?.ok && canAuthorizeMcp(data.capabilities);
  const needsConsent=canAuthorize && grants?.some(a=>!a.grant_id);
  function current(key:RequiredCapability) {
    if (release?.stage==='incompatible') return '版本不兼容';
    if (blocked.has(key)) return '部署已禁用';
    if (key==='mcp_tools' && needsConsent) return '待个人授权';
    if (checks.unavailableCapability(key)) return '本次不可用';
    return required.includes(key) ? '本次必需' : '本次可选';
  }
  const guidance=needsConsent ? '请先完成上方工具授权。'
    : missing.includes('mcp_tools') ? '请切换到已启用这些能力的部署，或联系管理员核对 MCP 安装和提交权限。'
    : missing.some(key=>blocked.has(key)) ? '请切换到已启用这些能力的部署，或联系管理员核对部署配置。'
    : '请选择其他部署，或联系管理员核对版本和测试证据。';
  return <fieldset className="runtime-checks" disabled={disabled||checks.busy}>
    <legend>本次任务必需能力</legend>
    {checks.consentMessage && <p role="status">{checks.consentMessage}</p>}
    {checks.authorizing && !checks.consentMessage && (checks.busy || grants?.length) ?
      <p role="status">另一会话正在处理工具授权，请等它结束后再变更授权。</p> : null}
    {!data ? <p>正在核对部署能力…</p> : !data.ok ? <p role="alert">{message(data.error)}</p> : <>
      {release ? <Release item={release} current={current}/> : <p>当前版本没有匹配的能力证据。</p>}
      {data.capabilities.mcp?.map(pin => {
        const grant=grants?.find(a=>a.installation_id===pin.installation_id);
        return <p key={pin.installation_id}>
          MCP · <bdi>{pin.name}</bdi> {pin.version} · {pin.tools.join('、')}
          {grant && (grant.grant_id || canAuthorize) ? <> · {grant.grant_id ? '已个人授权' : '需个人授权'} OAuth · {grant.scopes.join('、')}{' '}
            <button type="button" className="secondary" disabled={checks.authorizing} onClick={()=>void checks.changeConsent(pin.installation_id,grant.grant_id)}>
              {grant.grant_id ? '撤销个人授权' : '授权此工具'}
            </button></>
            : !canAuthorize || data.capabilities.missing.includes('mcp_tools') ? '（当前不可用）' : '（按部署授权，可由助手调用）'}
        </p>;
      })}
      {data.capabilities.memory_policy==='workspace' && <p>当前工作区保留笔记，可要求助手读取、更新或清空。请勿保存密钥。</p>}
      <div>{REQUIREMENTS.map(key=><label key={key}>
        <input type="checkbox" checked={required.includes(key)} disabled={mandatory.has(key) || (blocked.has(key) && !required.includes(key))} onChange={event=>{
          const checked=event.currentTarget.checked;
          setChosen(old=>checked?[...old,key]:old.filter(value=>value!==key));
        }}/>{names[key]}{blocked.has(key) && '（部署已禁用）'}</label>)}</div>
      {!!missing.length && <p role="alert">无法下发，未满足「{checks.missingLabel}」。{guidance}</p>}
    </>}
    <button type="button" onClick={checks.refresh}>刷新能力</button>
  </fieldset>;
}

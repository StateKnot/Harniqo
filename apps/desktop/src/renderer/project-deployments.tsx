import { useEffect, useRef, useState } from 'react';
import type { ManagedDeployment, WorkspaceResult } from '../shared/interface';
import { PageButtons, usePages, type Pages } from './directory-pages';
import { DeploymentConfigurationPanel } from './deployment-configuration';
import { AdmissionControls, useDeploymentAdmission } from './deployment-admission';

type ChangeListener = { onChange: (deploymentId: string) => void; onPublished: () => void };

const unavailable = () => ({ ok: false, error: 'business_unavailable' } as const);

function DirectoryError({ error }: { error: string }) {
  const text = error === 'management_unavailable' ? '当前平台未提供项目部署目录。'
    : error === 'access_denied' ? '当前账号没有此项目的部署管理权限。'
    : error === 'sign_in_required' ? '登录已过期，请重新登录。'
    : error === 'business_unavailable' ? '部署管理接口暂时无法连接。' : '目录无法读取，请刷新。';
  return <p role="status">{text}</p>;
}

type Created = {id: string; name: string};

function CreateDeployment({projectId,onCreated,onLost}: {
  projectId: string; onCreated: (deployment: Created)=>void; onLost: ()=>void;
}) {
  const [name,setName]=useState('');
  const [busy,setBusy]=useState(false);
  const [retry,setRetry]=useState<string>();
  const [error,setError]=useState('');
  const lock=useRef(false);
  const label=name.trim();
  const invalid=[...label].length>128 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(label);
  async function submit() {
    if (!label || invalid || lock.current) return;
    lock.current=true;
    setBusy(true);
    setError('');
    const key=retry ?? crypto.randomUUID();
    const result=await window.harniqo.createProjectDeployment(projectId,label,key).catch(unavailable);
    setBusy(false);
    lock.current=false;
    if (result.ok) {
      setRetry(undefined);
      setName('');
      onCreated(result.deployment);
      return;
    }
    if (result.error==='access_denied') return onLost();
    const uncertain=['business_unavailable','invalid_workbench_response'].includes(result.error);
    setRetry(uncertain ? key : undefined);
    setError(uncertain ? '未收到创建回执。重试时会沿用原操作编号。'
      : result.error==='deployment_name_taken' ? '项目中已有同名部署，请换一个名称或刷新目录。'
      : result.error==='sign_in_required' ? '登录已过期，请重新登录。'
      : result.error==='management_unavailable' ? '控制面尚未提供创建部署接口。'
      : '创建请求未完成，请刷新项目部署后重试。');
  }
  return <form className="create-deployment" onSubmit={event=>{ event.preventDefault(); void submit(); }}>
    <label>新建 Hermes 部署
      <input value={name} placeholder="部署名称，例如研发助手" required disabled={busy || !!retry}
        onChange={event=>{setName(event.currentTarget.value);setError('');}} />
    </label>
    <button type="submit" disabled={!label || invalid || busy}>{busy ? '正在创建…' : retry ? '重试创建' : '创建部署'}</button>
    {invalid && <p role="alert">名称最多 128 个字符，请去掉控制字符。</p>}
    {error && <p role="alert">{error}</p>}
  </form>;
}

function DeploymentsPage({ projectId, pages, onLost, onChange, onPublished }: { projectId: string; pages: Pages; onLost: () => void } & ChangeListener) {
  const [page, setPage] = useState<WorkspaceResult<{ deployments: ManagedDeployment[]; nextCursor: string | null }>>();
  const [created,setCreated]=useState<Created>();
  const [selected, setSelected] = useState<string>();
  const controls = useDeploymentAdmission(selected, undefined, {
    projectId, lost: onLost, changed: () => { if (selected) onChange(selected); },
    updated: admission => setPage(previous => previous?.ok ? { ...previous, deployments: previous.deployments.map(item =>
      item.id === admission.id ? { ...item, mode: admission.mode, revision: admission.revision } : item) } : previous),
  });
  useEffect(() => {
    let current = true;
    void window.harniqo.listProjectDeployments(projectId, pages.cursor ?? undefined).catch(unavailable).then(result => {
      if (!current) return;
      if (!result.ok && result.error === 'access_denied') onLost();
      else setPage(result);
    });
    return () => { current = false; };
  }, [projectId, pages.cursor]);
  if (!page) return <p role="status">正在读取项目部署…</p>;
  if (!page.ok) return <DirectoryError error={page.error} />;
  return <>
    <CreateDeployment projectId={projectId} onLost={onLost} onCreated={deployment=>{
      setCreated(deployment);
      setSelected(deployment.id);
    }} />
    {created && <p role="status">已创建「<bdi>{created.name}</bdi>」。选择配置组合，保存并发布后即可为成员授权。</p>}
    {created && !page.deployments.some(item=>item.id===created.id) &&
      <button type="button" onClick={()=>setSelected(created.id)} aria-pressed={selected===created.id}>
        <bdi>{created.name}</bdi> · 刚刚创建
      </button>}
    {page.deployments.length ? <ul className="project-deployment-list">{page.deployments.map(item => <li key={item.id}>
      <button type="button" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}>
        <bdi>{item.name}</bdi> · {item.mode === 'draining' ? '排空中' : '允许接单'}
        <small>{item.id}</small>
      </button>
    </li>)}</ul> : !created && <p>此页没有项目部署。填写名称即可创建。</p>}
    <PageButtons pages={pages} next={page.nextCursor} />
    {selected && <section aria-label="所选部署的管理设置">
      <h4><bdi>{selected===created?.id ? created.name : page.deployments.find(item => item.id === selected)?.name}</bdi></h4>
      <AdmissionControls control={controls} disabled={false} />
      <DeploymentConfigurationPanel key={selected} newlyCreated={created?.id===selected} projectId={projectId} deploymentId={selected} onLost={onLost} onPublished={onPublished} />
    </section>}
  </>;
}

function ProjectDeployments({ id, onLost, onChange, onPublished }: { id: string; onLost: () => void } & ChangeListener) {
  const pages = usePages();
  return <section aria-label="项目部署">
    <div className="workbench-heading"><h4>项目部署</h4><button type="button" onClick={pages.reload}>刷新项目部署</button></div>
    <DeploymentsPage key={pages.key} projectId={id} pages={pages} onLost={onLost} onChange={onChange} onPublished={onPublished} />
  </section>;
}

function ProjectsPage({ pages, onLost, onChange, onPublished }: { pages: Pages; onLost: () => void } & ChangeListener) {
  const [page, setPage] = useState<WorkspaceResult<{ projects: string[]; nextCursor: string | null }>>();
  const [project, setProject] = useState('');
  useEffect(() => {
    let current = true;
    void window.harniqo.listManagementProjects(pages.cursor ?? undefined).catch(unavailable).then(result => { if (current) setPage(result); });
    return () => { current = false; };
  }, [pages.cursor]);
  if (!page) return <p role="status">正在读取可管理项目…</p>;
  if (!page.ok) return <DirectoryError error={page.error} />;
  return <>
    {page.projects.length ? <>
      <label htmlFor="managed-project">可管理的项目</label>
      <select id="managed-project" value={project} onChange={event => setProject(event.currentTarget.value)}>
        <option disabled value="">选择项目</option>
        {page.projects.map(id => <option key={id} value={id}>{id}</option>)}
      </select>
    </> : <p>当前页没有可管理的项目。</p>}
    <PageButtons pages={pages} next={page.nextCursor} />
    {project && <ProjectDeployments key={project} id={project} onLost={onLost} onChange={onChange} onPublished={onPublished} />}
  </>;
}

export function ProjectDeploymentManagement({ onChange, onPublished }: ChangeListener) {
  const [open, setOpen] = useState(false);
  const [lost, setLost] = useState(false);
  const pages = usePages();
  return <details className="project-deployments" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>项目部署管理</summary>
    {open && <>
      <button type="button" onClick={() => { setLost(false); pages.reload(); }}>刷新项目目录</button>
      {lost && <p role="status">部署或访问权限已变更，已重新读取项目目录。</p>}
      <ProjectsPage key={pages.key} pages={pages} onChange={onChange} onPublished={onPublished} onLost={() => { setLost(true); pages.reload(); }} />
    </>}
  </details>;
}

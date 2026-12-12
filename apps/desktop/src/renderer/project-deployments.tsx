import { useEffect, useState } from 'react';
import type { ManagedDeployment, WorkspaceResult } from '../shared/interface';
import { DeploymentConfigurationPanel } from './deployment-configuration';
import { AdmissionControls, useDeploymentAdmission } from './deployment-admission';

type ChangeListener = { onChange: (deploymentId: string) => void; onPublished: () => void };

const unavailable = () => ({ ok: false, error: 'business_unavailable' } as const);

function usePages() {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [refresh, setRefresh] = useState(0);
  const cursor = cursors.at(-1) ?? null;
  return {
    cursor, key: String(cursor) + '/' + refresh, hasPrevious: cursors.length > 1,
    next: (value: string) => setCursors(past => past.at(-1) === value ? past : [...past.slice(-31), value]),
    previous: () => setCursors(past => past.length > 1 ? past.slice(0, -1) : past),
    first: () => setCursors([null]), reload: () => setRefresh(value => value + 1),
  };
}
type Pages = ReturnType<typeof usePages>;

function PageButtons({ pages, next }: { pages: Pages; next: string | null }) {
  return <div className="workbench-history-pages">
    {pages.cursor && <button type="button" onClick={pages.first}>首页</button>}
    {pages.hasPrevious && <button type="button" onClick={pages.previous}>上一页</button>}
    {next && <button type="button" onClick={() => pages.next(next)}>下一页</button>}
  </div>;
}
function DirectoryError({ error }: { error: string }) {
  const text = error === 'management_unavailable' ? '当前平台未提供项目部署目录。'
    : error === 'access_denied' ? '当前账号没有此项目的部署管理权限。'
    : error === 'sign_in_required' ? '登录已过期，请重新登录。'
    : error === 'business_unavailable' ? '部署管理接口暂时无法连接。' : '目录无法读取，请刷新。';
  return <p role="status">{text}</p>;
}

function DeploymentsPage({ projectId, pages, onLost, onChange, onPublished }: { projectId: string; pages: Pages; onLost: () => void } & ChangeListener) {
  const [page, setPage] = useState<WorkspaceResult<{ deployments: ManagedDeployment[]; nextCursor: string | null }>>();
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
    {page.deployments.length ? <ul className="project-deployment-list">{page.deployments.map(item => <li key={item.id}>
      <button type="button" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}>
        <bdi>{item.name}</bdi> · {item.mode === 'draining' ? '排空中' : '允许接单'}
        <small>{item.id}</small>
      </button>
    </li>)}</ul> : <p>此页没有项目部署。</p>}
    <PageButtons pages={pages} next={page.nextCursor} />
    {selected && <section aria-label="所选部署的管理设置">
      <h4>{page.deployments.find(item => item.id === selected)?.name}</h4>
      <AdmissionControls control={controls} disabled={false} />
      <DeploymentConfigurationPanel key={selected} projectId={projectId} deploymentId={selected} onLost={onLost} onPublished={onPublished} />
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

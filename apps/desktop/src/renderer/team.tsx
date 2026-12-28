import { AuditTrail } from './audit';
import {useRef,useState,type FormEvent} from 'react';
import type {TeamAction, TeamMember, TeamPage, TeamQuery, ProjectRole} from '@harniqo/client/runtime';

const roles={owner:'所有者',admin:'组织管理员',member:'普通成员',guest:'待加入',maintainer:'项目管理',
  viewer:'查看',operator:'操作',approver:'审批',deployment_manager:'旧版部署管理（含文件审批）'};
const projectRoles:ProjectRole[]=['maintainer','operator','approver','viewer'];
const labels=(list:(keyof typeof roles)[])=>list.map(role=>roles[role]).join('、');
const errors:Record<string,string>={
  team_changed:'成员或权限已变化，请刷新后确认最新状态。',
  access_denied:'当前身份没有此权限，或邀请已失效。首次启用团队时需由部署管理员指定所有者。',
  invalid_workbench_input:'请检查身份标识、项目名称和配额。',
  user_action_required:'请点击按钮确认此操作。',
  sign_in_required:'请重新登录。',
};
type Commit=(action:TeamAction)=>void;

function ProjectAccess({member,project,commit}:{member:TeamMember;project:string;commit:Commit}) {
  const existing=member.roles.length>0;
  function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    const selected=projectRoles.filter(key=>data.has(key));
    if (!selected.length) return;
    commit({action:existing?'set_project':'invite_project',project_id:project,target_id:member.id,
      roles:selected.includes('maintainer')?['maintainer']:selected});
  }
  return <form onSubmit={save}>
    {member.roles.includes('deployment_manager') && <p>
      此成员目前可审批文件。保存后，所选角色会替换旧版部署管理授权。若要保留文件审批权，请勾选「审批」或「项目管理」。
    </p>}
    {projectRoles.map(role=><label key={role}>
      <input type="checkbox" name={role} defaultChecked={member.roles.includes(role)}/>{roles[role]}
    </label>)}
    <button type="submit">{existing?'保存项目权限':'邀请加入项目'}</button>
    {existing&&<button type="button" className="secondary" onClick={()=>commit({
      action:'set_project',project_id:project,target_id:member.id,roles:[],
    })}>移出项目</button>}
  </form>;
}

function Directory({page,commit}:{page:Extract<TeamPage,{section:'members'}>;commit:Commit}) {
  const project=page.project_id;
  return <>
    {project?<p>项目 {project} · 项目管理包含操作、审批和查看。操作与审批可同时勾选。移出后不再能访问该项目。</p>
      :<form onSubmit={event=>{
        event.preventDefault();
        const data=new FormData(event.currentTarget);
        commit({action:'invite_org',subject:String(data.get('subject')),roles:[data.get('role')==='admin'?'admin':'member']});
      }}>
        <label>被邀请人的 OIDC 身份标识<input name="subject" required maxLength={255} autoComplete="off" spellCheck={false}/></label>
        <label>组织角色<select name="role"><option value="member">普通成员</option>
          {page.authority==='owner'&&<option value="admin">组织管理员</option>}</select></label>
        <button type="submit">邀请加入组织</button>
      </form>}
    <p>邀请 7 天有效。请对方使用指定身份登录，在「我的邀请」中接受。</p>
    {page.items.map(member=><article key={member.id+'-'+page.revision}>
      <strong>{roles[member.authority]}{member.id===page.principal_id?'（我）':''}</strong> <code>{member.id}</code>
      {project && <p>{member.roles.length?labels(member.roles):'尚未加入该项目'}</p>}
      {project && member.authority==='member' && <ProjectAccess member={member} project={project} commit={commit}/>}
      {!project && member.id!==page.principal_id && member.authority!=='owner' && <div>
        {page.authority==='owner' && <>
          <button onClick={()=>commit({action:'set_org',target_id:member.id,roles:[member.authority==='admin'?'member':'admin']})}>
            {member.authority==='admin'?'撤销管理员':'设为管理员'}</button>
          <button className="secondary" onClick={()=>commit({action:'transfer',target_id:member.id})}>转让所有权</button>
        </>}
        {(page.authority==='owner'||member.authority==='member') &&
          <button className="secondary" onClick={()=>commit({action:'set_org',target_id:member.id,roles:['removed']})}>移出组织</button>}
      </div>}
    </article>)}
  </>;
}

export function TeamPanel({subject,changed}:{subject:string;changed:()=>void}) {
  const [page,setPage]=useState<TeamPage>();
  const [query,setQuery]=useState<TeamQuery>({section:'projects'});
  const [saving,setSaving]=useState(false);
  const [loading,setLoading]=useState(false);
  const busy=saving||loading;
  const [status,setStatus]=useState('');
  const panel=useRef<HTMLDetailsElement>(null);
  const read=useRef(0);
  const manager=page?.authority==='admin'||page?.authority==='owner';
  async function load(next:TeamQuery,notice='') {
    const ticket=++read.current;
    setLoading(true); setStatus(notice); setQuery(next); setPage(undefined);
    try {
      const result=await window.harniqo.readTeam(next);
      if(ticket!==read.current) return;
      if(result.ok) setPage(result.page);
      else setStatus(notice+(errors[result.error]??'无法读取团队，请检查平台连接后刷新。'));
    } catch { if(ticket===read.current) setStatus(notice+'无法读取团队。'); }
    finally { if(ticket===read.current) setLoading(false); }
  }
  async function commit(command:TeamAction) {
    if (!page||busy) return;
    const reviewed=read.current;
    setSaving(true); setStatus('');
    try {
      const response=await window.harniqo.changeTeam({...command,principal_id:page.principal_id,
        organization_id:page.organization_id,revision:page.revision});
      if(!response.ok && response.error==='cancelled') {
        if(reviewed===read.current) setStatus('已取消。');
        else if(panel.current?.open) void load(query,'已取消。');
        return;
      }
      const notice=response.ok?'已保存。':errors[response.error]??'提交结果未确认，请核对列表后再操作。';
      if(response.ok) changed();
      if(!panel.current?.open) return;
      void load(command.action==='accept'||command.action==='transfer'?{section:'projects'}
        :command.action.startsWith('invite_')?{section:'invitations'}:query,notice);
    } catch { setPage(undefined); setStatus('提交结果未确认，请刷新检查。'); }
    finally { setSaving(false); }
  }
  return <details ref={panel} className="team-panel" onToggle={event=>{
    if(event.target!==event.currentTarget) return;
    if(!event.currentTarget.open) {
      read.current++;
      setPage(undefined);
      setStatus('');
      setLoading(false);
    } else if(!saving) void load(query);
  }}>
    <summary>组织、项目与邀请</summary>
    <p>我的 OIDC 身份标识　<bdi>{subject}</bdi></p>
    <fieldset disabled={busy}>
      <nav aria-label="团队管理">
        <button onClick={()=>void load({section:'projects'})}>我的项目</button>
        {manager&&<button onClick={()=>void load({section:'members'})}>组织成员</button>}
        <button onClick={()=>void load({section:'invitations'})}>我的邀请</button>
        <button className="secondary" onClick={()=>void load(query)}>刷新</button>
      </nav>
      <p role="status">{busy?'正在处理…':status}</p>
      {page&&<>
        <h3>{page.name} · {roles[page.authority]}</h3>
        <p>我的成员编号　<code>{page.principal_id}</code></p>
        {manager && <AuditTrail projectId={null}/>}
        {page.section==='projects' && <>
          {manager&&<form key={page.revision} onSubmit={event=>{
            event.preventDefault(); const data=new FormData(event.currentTarget);
            void commit({action:'create_project',name:String(data.get('name')).trim(),
              run_limit:Number(data.get('runs')),concurrent_limit:Number(data.get('parallel'))});
          }}>
            <label>项目名<input name="name" required maxLength={128}/></label>
            <label>运行次数上限<input name="runs" type="number" min={1} required/></label>
            <label>并发上限<input name="parallel" type="number" min={1} required/></label>
            <button type="submit">创建项目</button>
          </form>}
          {page.items.map(item=><article key={item.id}>
            <strong>{item.name}</strong> · {labels(item.roles)}
            {item.manage&&<button onClick={()=>void load({section:'members',project_id:item.id})}>项目成员</button>}
            <p><code>{item.id}</code></p>
          </article>)}
          {!page.items.length&&<p>暂无可访问的项目。请查看「我的邀请」。</p>}
        </>}
        {page.section==='members'&&<Directory page={page} commit={commit}/>}
        {page.section==='invitations'&&<>
          {page.items.map(item=><article key={item.id}>
            <strong>{item.project_id?'项目':'组织'} · {item.name}</strong> · {labels(item.roles)}
            <p>邀请人 {item.sender} · 接收人 {item.recipient}</p>
            <p>有效期至 {new Date(item.expires_at*1000).toLocaleString()}</p>
            {item.recipient===page.principal_id?<button onClick={()=>void commit({action:'accept',invitation_id:item.id})}>接受邀请</button>
              :<button className="secondary" onClick={()=>void commit({action:'revoke',invitation_id:item.id})}>撤销邀请</button>}
          </article>)}
          {!page.items.length&&<p>暂无待处理邀请。</p>}
        </>}
        {query.after&&<button onClick={()=>{const {after,...first}=query;void load(first);}}>返回首页</button>}
        {page.next&&<button onClick={()=>void load({...query,after:page.next!})}>下一页</button>}
      </>}
    </fieldset>
  </details>;
}

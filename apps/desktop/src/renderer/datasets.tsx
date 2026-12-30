import { useEffect,useRef,useState } from 'react';
import type { DatasetDetail,DatasetPage,DatasetPreview,DatasetSample,DatasetVersion,
  EvaluationProject,EvaluationProjects } from '@harniqo/client/runtime';
import { ExperimentEditor, ExperimentHistory } from './experiments';
import type { DatasetAction,HarnessDeployment } from '../shared/interface';
import judge from './dataset-judge.json';
import browser from './dataset-browser.json';
import code from './dataset-code.json';
import documents from './dataset-documents.json';
import starter from './dataset-starter.json';
import text from './dataset-text.json';

type Props={targets?:HarnessDeployment[];errorMessage:(code:string)=>string};
type PickerProps=Props & {chooseProject?:()=>void;refreshDisabled?:boolean};
const labels:Record<DatasetSample['verifier'],string>={
  exact_text:'文本匹配',artifact_sha256:'产物哈希',code:'代码测试',file:'文件结构',browser:'浏览器状态',judge:'模型评审',human:'人工复核',
};

function Samples({tasks}:{tasks:DatasetSample[]}) {
  const [index,setIndex]=useState(0);
  const task=tasks[index]??tasks[0]!;
  return <article>
    <label>样本预览<select value={index} onChange={e=>setIndex(Number(e.currentTarget.value))}>
      {tasks.map((t,i)=><option key={t.id} value={i}>{i+1} · {t.id}</option>)}
    </select></label>
    <p>{labels[task.verifier]} · {task.require_approval?'需要人工审批':'未额外要求审批'}</p>
    {task.judge_sha256 && <p>模型评审规则 SHA-256 · {task.judge_sha256}</p>}
    {task.judge && <details><summary>查看评审标准 · {task.judge.model}</summary>
      <p>评审配置 · {task.judge.profile_id}</p>
      <ol>{task.judge.rubric.map((criterion,i)=><li key={i}>{criterion}</li>)}</ol>
    </details>}
    <pre>{task.prompt}</pre>
    <p>成功条件 · {task.success_condition}</p>
    <details><summary>核对输入与评分摘要 · {task.files.length} 个附件</summary>
      {task.files.map(f=><p key={f.filename}><bdi>{f.filename}</bdi> · {f.size_bytes} 字节 · {f.sha256}</p>)}
      <p>输入 SHA-256 · {task.input_sha256}</p><p>评分 SHA-256 · {task.verifier_sha256}</p>
    </details>
  </article>;
}

function Version({item}:{item:DatasetPreview|DatasetVersion}) {
  return <>
    <h4><bdi>{item.name}</bdi> · v{item.version} · {item.task_count} 项</h4>
    <p>许可 · <bdi>{item.license}</bdi> · {item.confidential?'保密，仅维护者可预览':'项目成员可预览'}</p>
    {'id' in item && <p>版本 ID · {item.id} · {new Date(item.created_at).toLocaleString()}</p>}
    <p>内容 SHA-256 · {item.sha256}</p>
  </>;
}

function ProjectDatasets({project,errorMessage,refresh,targets=[]}:{project:EvaluationProject;refresh:(notice?:string)=>void}&Props) {
  const projectId=project.project_id;
  const [page,setPage]=useState<DatasetPage>();
  const [detail,setDetail]=useState<DatasetDetail>();
  const versionPanel=useRef<HTMLElement>(null);
  useEffect(()=>{if(detail) versionPanel.current?.focus();},[detail]);
  const [preview,setPreview]=useState<DatasetPreview>();
  const [json,setJson]=useState('');
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const [fileIssue,setFileIssue]=useState('');
  const [notice,setNotice]=useState('');
  const [approved,setApproved]=useState(false);
  function edit(text:string) {
    setJson(text);setPreview(undefined);setDetail(undefined);setIssue('');setFileIssue('');setApproved(false);setNotice('');
  }
  async function loadFile(file:File) {
    setBusy(true);setApproved(false);setPreview(undefined);setFileIssue('');setIssue('');setNotice('');
    try {
      if(file.size>1048576) {setFileIssue('请选择 1 MiB 以内的任务集 JSON。');return;}
      const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
      if(!text.trim()) {setFileIssue('文件为空。');return;}
      const data:unknown=JSON.parse(text);
      if(!data||typeof data!=='object'||!('tasks' in data)||!Array.isArray(data.tasks)||!data.tasks.length) {
        setFileIssue('请选择包含非空 tasks 列表的任务集。');return;
      }
      edit(text);
    } catch(error) {
      setFileIssue(error instanceof SyntaxError?'JSON 格式错误。':'无法读取文件，请选择 UTF-8 编码的 JSON 文件。');
    }
    finally {setBusy(false);}
  }
  async function act(action:DatasetAction) {
    if(busy) return;
    setBusy(true);setIssue('');setNotice('');setFileIssue('');
    const reuse=action.action==='read' && preview?.existing_id===action.id ? preview : undefined;
    if(action.action==='preview'||action.action==='read') {
      if(!reuse) setPreview(undefined);
      setDetail(undefined);setApproved(false);
    }
    try {
      const result=await window.harniqo.dataset(action);
      if(!result.ok) {
        if(result.error==='access_denied'||result.error==='sign_in_required') {refresh();return;}
        if(result.error==='dataset_changed') {
          setPreview(undefined);setApproved(false);setIssue('已有新版本，请重新校验并核对版本编号。');
        } else if(result.error==='invalid_workbench_input') {
          setIssue('导入校验失败。请检查 JSON 格式、许可、唯一任务 ID、附件内容和哈希、评分规则及 1 MiB 大小上限。');
        } else setIssue(errorMessage(result.error));
      } else if('page' in result) setPage(result.page);
      else if('detail' in result) {
        const v=result.detail.version;
        if(reuse && (v.id!==reuse.existing_id||v.sha256!==reuse.sha256||v.version!==reuse.version)) {
          setPreview(undefined);setIssue('读取的版本与预览不一致，请重新校验。');return;
        }
        setPreview(undefined);setDetail(result.detail);
      }
      else if('preview' in result) setPreview(result.preview);
      else if('published' in result) {
        const v=result.published;
        setDetail({version:v,tasks:preview!.tasks});editAfterPublish();
        setNotice('已发布 '+v.name+' · v'+v.version);
        setPage(old=>({items:[v,...(old?.items??[]).filter(i=>i.id!==v.id)],next_cursor:old?.next_cursor??null}));
      }
    } catch {setIssue('未收到回执，请保持内容不变后重试。');}
    finally {setBusy(false);}
  }
  function editAfterPublish(){setPreview(undefined);setApproved(false);setJson('');}
  const list=(cursor:string|null)=>void act({action:'list',projectId,cursor});
  useEffect(()=>{list(null);},[projectId]);
  return <>
    <p role="status">{busy?'正在读取或校验任务集…':notice}</p>
    {issue && !preview && <p role="alert">{issue}</p>}
    <ExperimentHistory key={projectId} canSubmit={project.can_submit} projectId={projectId} errorMessage={errorMessage} denied={refresh}/>
    <button type="button" disabled={busy} onClick={()=>list(null)}>刷新版本列表</button>
    {page && <div className="comparison-history">
      {!page.items.length && <p>项目还没有已发布的任务集。</p>}
      {page.items.map(v=><button type="button" key={v.id} disabled={busy} onClick={()=>void act({action:'read',projectId,id:v.id})}>
        <bdi>{v.name}</bdi> · v{v.version} · {v.task_count} 项 · {v.confidential?'保密':'项目可见'}</button>)}
      {page.next_cursor && <button type="button" disabled={busy} onClick={()=>list(page.next_cursor)}>更早版本</button>}
    </div>}
    {detail && <section ref={versionPanel} tabIndex={-1} aria-label="已选任务集版本"><Version item={detail.version}/>
      {detail.tasks?<Samples key={detail.version.id} tasks={detail.tasks}/>:<p>该版本保密，仅维护者可查看样本。</p>}
    </section>}
    {detail && project.can_submit && <ExperimentEditor key={detail.version.id} projectId={projectId} version={detail.version}
      targets={targets} errorMessage={errorMessage} denied={refresh}/>}
    {project.can_publish && <fieldset disabled={busy}>
      <legend>导入并发布任务集</legend>
      <p>选择示例或导入 UTF-8 JSON 文件（最多 1 MiB）。同名修改将创建新版本。请勿填写凭据。</p>
      <button type="button" onClick={()=>edit(JSON.stringify(text,null,2))}>载入单题纯文本示例</button>
      <p>适合对比原生 Harness 和插件。无需附件，按回复文本独立评分。发布后选择部署，将重复次数设为 1，每个候选只运行一次。</p>
      <button type="button" onClick={()=>edit(JSON.stringify(starter,null,2))}>载入 20 项示例</button>
      <button type="button" onClick={()=>edit(JSON.stringify(documents,null,2))}>载入 4 项文件与办公文档示例</button>
      <p>示例覆盖 CSV、Excel、Word 和 PowerPoint。按顺序填写检查项，所有检查通过才计为通过。规则和预期值仅用于独立评分。</p>
      <button type="button" onClick={()=>edit(JSON.stringify(code,null,2))}>载入 Python 代码测试示例</button>
      <p>提交一个 Python 3.12 文件（最多 256 KiB）。每题可设置 1 至 8 个独立用例，按字节匹配标准输出，包含换行。示例用例公开，正式评测请替换为私有用例。</p>
      <button type="button" onClick={()=>edit(JSON.stringify(judge,null,2))}>载入模型评审示例</button>
      <button type="button" onClick={()=>edit(JSON.stringify(browser,null,2))}>载入浏览器预约示例</button>
      <p>浏览器评分会在离线页面重放点击、填写和选择操作。请附上单个可信的 page.html（最多 128 KiB），并在规则中填写同一份文件的 SHA-256。预期结果请只放在评分规则中。</p>
      <label>选择任务集文件<input type="file" accept=".json,application/json" onChange={e=>{
        const file=e.currentTarget.files?.[0];
        e.currentTarget.value='';
        if(file) void loadFile(file);
      }}/></label>
      {fileIssue && <p role="alert">{fileIssue}未导入新文件。{json&&'已保留原内容，请重新校验。'}</p>}
      <label>任务集 JSON<textarea value={json} rows={6} spellCheck={false} onChange={e=>edit(e.currentTarget.value)}/></label>
      <p>校验会将完整内容发送到所选项目。保密任务请将 confidential 设为 true。</p>
      <button type="button" disabled={!json.trim()} onClick={()=>void act({action:'preview',projectId,json})}>校验并预览</button>
      {preview && <section>
        <Version item={preview}/><Samples key={preview.sha256} tasks={preview.tasks}/>
        {issue && <p role="alert">{issue}</p>}
        {preview.existing_id?<>
          <p>内容与版本 v{preview.version} 相同，无需重复发布。版本 ID · {preview.existing_id}</p>
          <button type="button" onClick={()=>void act({action:'read',projectId,id:preview.existing_id!})}>
            打开已发布版本 v{preview.version}</button>
        </>:<>
          <label><input type="checkbox" checked={approved} onChange={e=>setApproved(e.currentTarget.checked)}/>
            我已确认本项目有权使用这些任务、输入与评分材料，并核对了保密设置</label>
          <button type="button" disabled={!approved} onClick={()=>void act({action:'publish',projectId,digest:preview.sha256})}>
            发布任务集 v{preview.version}</button>
        </>}
      </section>}
    </fieldset>}
  </>;
}

function ProjectPicker({errorMessage,targets=[],chooseProject,refreshDisabled}:PickerProps) {
  const [directory,setDirectory]=useState<EvaluationProjects>();
  const [selected,setSelected]=useState('');
  const [issue,setIssue]=useState('');
  const [notice,setNotice]=useState('');
  const [revision,setRevision]=useState(0);
  const project=directory?.items.find(p=>p.project_id===selected);
  async function load(cursor:string|null,reason='') {
    // A fast refresh can be batched with the reset and still return the same
    // project. Never reuse its previous report after an access change.
    setRevision(value=>value+1);
    setDirectory(undefined);setIssue('');setNotice(reason);
    try {
      const result=await window.harniqo.dataset({action:'projects',cursor});
      if(!result.ok) setIssue(errorMessage(result.error));
      else if('directory' in result) {
        setDirectory(result.directory);setSelected(result.directory.items[0]?.project_id??'');
      }
    } catch {setIssue('项目列表加载失败。');}
  }
  useEffect(()=>{void load(null);},[]);
  return <>
    {issue && <p role="alert">{issue}</p>}
    {notice&&<p role="alert">{notice}</p>}
    {directory && (directory.items.length?<label>评测项目<select value={selected} onChange={e=>{setNotice('');setSelected(e.currentTarget.value);}}>
      {directory.items.map(p=><option key={p.project_id} value={p.project_id}>{p.project_id} · {p.can_publish?'可发布':p.can_submit?'可运行':'只读'}</option>)}
    </select></label>:<>
      <p role="status">当前工作台项目没有可读取的评测内容。</p>
      {chooseProject && <button type="button" disabled={refreshDisabled} onClick={chooseProject}>刷新并选择工作台项目</button>}
    </>)}
    <button type="button" disabled={!directory&&!issue} onClick={()=>void load(null)}>刷新项目与权限</button>
    {directory?.next_cursor && <button type="button" onClick={()=>void load(directory.next_cursor)}>下一页项目</button>}
    {project && <ProjectDatasets targets={targets} key={revision+':'+selected} project={project} errorMessage={errorMessage} refresh={notice=>void load(null,notice)}/>}
  </>;
}
export function Datasets(props:PickerProps) {
  const [open,setOpen]=useState(false);
  return <details className="comparison datasets" onToggle={e=>{if(e.target===e.currentTarget)setOpen(e.currentTarget.open);}}>
    <summary>批量评测 · 任务集与实验</summary>
    {open && <ProjectPicker {...props}/>}
  </details>;
}

// Public, fixed example from Harniqo aa550b03, docs/operations/m607-installed-save-2026-12-29.json.
// Replaying the experiment uses no credentials and never contacts a model.
const agents = [
  {"id":"hermes","name":"Hermes","input":9492,"out":242,"requests":3},
  {"id":"openclaw","name":"OpenClaw","input":15041,"out":398,"requests":4},
  {"id":"opencode","name":"OpenCode","input":13071,"out":298,"requests":3}
];
const orders = [
  ["East","paid",47],
  ["West","paid",31],
  ["East","refunded",17],
  ["West","paid",29],
  ["East","paid",8]
];
const reply = 'East=55,West=60';
const total = a => a.input + a.out;
const maxTokens = Math.max(...agents.map(total));
const number = n => n.toLocaleString('en-US');
const node = selector => document.querySelector(selector);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const portrait = agent => `<img class="avatar" width="29" height="29" alt="" src="${agent.id}.svg">`;
const panel = node('#panel');
const lang = node('#locale');
let en = new URLSearchParams(location.search).get('lang') === 'en';
let view = 'overview';
const t = (zh, english) => en ? english : zh;
const badge = () => `<span class="badge">${icon('pass')}${t('通过','Pass')}</span>`;
const back = () => `<button class="text-button" data-view="overview">${icon('compare')}${t('查看总览','All results')}</button>`;
const heading = (title,action=back()) => `<div class="headline"><h2>${title}</h2>${action}</div>`;
const prompt = () => t('只统计已付款订单，按地区汇总金额。','Sum paid orders by region.');
function overview(){
  const row = a => `<tr>
    <th scope="row"><button data-view="${a.id}" class="agent-name">${portrait(a)}${a.name}</button></th>
    <td><code>${reply}</code></td>
    <td>${badge()}</td>
    <td class="quantity">${a.requests}</td>
    <td><div class="measure"><div class="track"><span class="${a.id}" style="width:${100*total(a)/maxTokens}%"></span></div>${number(total(a))}</div></td>
  </tr>`;
  return heading(t('已付款订单汇总','Paid orders by region'),`<span class="summary">${icon('pass')}${t('3 / 3 通过','3 / 3 passed')}</span>`)+
    `<div class="prompt"><button data-view="input" class="attachment">${icon('file')}orders.txt</button><span>${prompt()}</span></div>
     <table class="overview">
       <thead><tr><th>Harness</th><th>${t('实际回复','Reply')}</th><th>${t('独立评分','Grade')}</th><th class="quantity">${t('请求','Calls')}</th><th>${t('用量','Usage')} (Tokens)</th></tr></thead>
       <tbody>${agents.map(row).join('')}</tbody>
     </table>
     <p class="hint">${icon('info')}${t('选择 Harness 名称，查看单次运行的输入与输出用量。','Select a harness name to inspect input and output tokens.')}</p>`;
}
function inputView(){
  return heading(t('任务输入','Task input'))+
    `<p class="prompt">${prompt()} ${t('只回复一行，格式为 East=整数,West=整数。','Reply in one line, East=integer,West=integer.')}</p>
     <table class="orders">
       <thead><tr><th>region</th><th>status</th><th>amount</th></tr></thead>
       <tbody>${orders.map(([region,status,amount]) => `<tr class="${status}"><td>${region}</td><td>${status}</td><td>${amount}</td></tr>`).join('')}</tbody>
     </table>
     <a class="hint" href="https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/examples/evaluation/comparison/orders.txt">${icon('file')}${t('查看原始文件','View original file')} · orders.txt</a>`;
}
function scoreView(){
  const sums = ['East','West'].map(region=>{
    const amounts = orders.filter(([r,s])=>r===region && s==='paid').map(x=>x[2]);
    return [region, amounts.join(' + '), amounts.reduce((a,b)=>a+b,0)];
  });
  const expected = sums.map(([r,,v])=>r+'='+v).join(',');
  return heading(t('独立评分','Independent grading'))+
   `<p class="prompt">${t('每份回复都在隔离环境中单独判分。只有与预期文本完全一致才通过。','Each reply was graded in isolation. A pass required an exact match.')}</p>
    <div class="sums">${sums.map(([r,calc,v])=>`<div><span>${r}</span><code>${calc} = <strong>${v}</strong></code></div>`).join('')}</div>
    <p class="hint">${icon('info')}${t('东区金额为 17 的订单已退款，不参与求和。','The refunded East order for 17 is excluded.')}</p>
    <div class="verdict"><div>${t('预期回复','Expected')}<code>${expected}</code></div><strong>${icon('pass')}${t('三份回复全部匹配','All three replies match')}</strong></div>`;
}
function agentView(a){
  const stats = [[t('模型请求','Model calls'),a.requests], [t('输入 Token','Input tokens'),a.input],
    [t('输出 Token','Output tokens'),a.out], [t('合计 Token','Total tokens'), total(a)]];
  return heading(portrait(a)+a.name)+
    `<p class="prompt">${prompt()}</p>
     <div class="verdict"><div>${t('实际回复','Reply')}<code>${reply}</code></div>${badge()}</div>
     <dl class="stats">${stats.map(([key,n])=>`<div><dt>${key}</dt><dd>${number(n)}</dd></div>`).join('')}</dl>
     <button class="text-button" data-view="score">${icon('sign')}${t('查看评分依据','Inspect grade')}</button>`;
}
function render(){
  document.querySelectorAll('.sidebar [data-view]').forEach(button=>{
    button.setAttribute('aria-pressed',button.dataset.view===view);
  });
  if(view==='overview') panel.innerHTML=overview();
  else if(view==='input') panel.innerHTML=inputView();
  else if(view==='score') panel.innerHTML=scoreView();
  else panel.innerHTML=agentView(agents.find(a=>a.id===view));
}
node('#workspace .window').addEventListener('click', event=>{
  const button=event.target.closest('button[data-view]');
  if(!button) return;
  const fromPanel=panel.contains(button);
  view=button.dataset.view;
  render();
  if(fromPanel) node(`.sidebar [data-view="${view}"]`).focus({preventScroll:true});
});

const samples = node('#commands').textContent;
const desktop = [
  'pnpm --filter @harniqo/desktop exec install-electron',
  'pnpm build:desktop',
  'pnpm --filter @harniqo/desktop start'
].join('\n');
let mode = 'check';
let copied;
function showCode(){
  clearTimeout(copied);
  node('#copy span').textContent=t('复制','Copy');
  document.querySelectorAll('[data-code]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.code===mode));
  node('#commands').textContent=mode==='check'?samples:desktop;
  node('#code-note').textContent=mode==='check' ?
    t('成功时会显示 file、code、approval 和 offline inputs only。','Look for file, code, approval and offline inputs only.') :
    t('先检查样例，再在同一目录启动。下发指令需要已配置的站点和部署权限。','Run after the sample check in the same directory. Sending a task requires a configured site and deployment access.');
}
document.querySelectorAll('[data-code]').forEach(b=>b.addEventListener('click',()=>{ mode=b.dataset.code;showCode(); }));
node('#copy').addEventListener('click',async()=>{
  clearTimeout(copied);
  const text=node('#commands').textContent;
  try{
    await navigator.clipboard.writeText(text);
    node('#copy span').textContent=t('已复制','Copied');
  }catch{
    const range=document.createRange();
    range.selectNodeContents(node('#commands'));
    const selection=window.getSelection();
    selection.removeAllRanges();selection.addRange(range);
    node('#copy span').textContent=t('请手动复制','Select & copy');
  }
  copied=setTimeout(()=>{node('#copy span').textContent=t('复制','Copy')},2400);
});
const menu=node('#menu');
function setMenu(open){
  menu.setAttribute('aria-expanded',open);
  node('#navigation').classList.toggle('open',open);
}
menu.addEventListener('click',()=>setMenu(menu.getAttribute('aria-expanded')!=='true'));
document.addEventListener('click',e=>{if(!menu.contains(e.target))setMenu(false)});
document.addEventListener('keydown',e=>{if(e.key==='Escape' && menu.getAttribute('aria-expanded')==='true'){setMenu(false);menu.focus()}});

function localize(){
  document.documentElement.lang=t('zh-CN','en');
  document.title=t('Harniqo Desktop · 多 Agent 桌面工作台','Harniqo Desktop · A desktop for your cloud agents');
  document.querySelectorAll('[data-en]').forEach(element=>{
    if(!element.dataset.zh) element.dataset.zh=element.innerHTML;
    if(en) element.textContent=element.dataset.en;
    else element.innerHTML=element.dataset.zh;
  });
  document.querySelectorAll('[data-label]').forEach(el=>{
    if(!el.dataset.original) el.dataset.original=el.getAttribute('aria-label');
    el.setAttribute('aria-label',t(el.dataset.original,el.dataset.label));
  });
  lang.setAttribute('aria-label',t('Switch to English','切换至中文'));
  node('#locale span').textContent=t('EN','中文');
  render();showCode();drawTour();drawFeatures();drawDirectory();
}
lang.addEventListener('click',()=>{
  en=!en;
  const u=new URL(location.href);
  if(en) u.searchParams.set('lang','en'); else u.searchParams.delete('lang');
  if(location.protocol!=='file:') history.replaceState(null,'',u);
  localize();
});

// The tour never calls a model. It uses separate scenes for documentation
// examples and recorded runs, with a link to the relevant source for each.
const source='https://github.com/StateKnot/Harniqo/blob/m2/session-history/';
const records='docs/operations/';
const tourLabels=[
 ['terminal','指令与对话','Chat & handoff'],['folder','运行历史','Run history'],['sign','任务与审批','Approvals'],
 ['compare','对比与评测','Evaluation'],['cloud','部署与管理','Deployments']
];
let route=0;
function drawTour(){
  const titles=[
    ['把订单汇总交给 OpenCode','Hand off the order report'],
    ['断线重连，找回执行记录','Recover a run after reconnecting'],
    ['审批超时后，任务如何处理？','What happens after expiry?'],
    ['固定条件，再跑一次','Rerun with the same settings'],
    ['选择当前项目的执行环境','Pick a deployment']
  ];
  const evidence=['m302-installed-handoff-2026-12-28','m407-installed-receipt-history-2026-12-29',
    'm407-installed-approval-deadlines-2026-12-29','m607-installed-fixed-rerun-2026-12-29'];
  const labels=tourLabels.map(([ico,z,e],i)=>`<button data-route="${i}" aria-pressed="${route===i}">${icon(ico)}${t(z,e)}</button>`);
  node('#routes').innerHTML=labels.join('');
  const list=rows=>'<div class="scene-list">'+rows.map(([a,b,c])=>'<div><i></i><span><b>'+a+'</b><small>'+b+'</small></span><strong>'+c+'</strong></div>').join('')+'</div>';
  const scenes=[
    '<div class="trail"><b>Octop</b><span>→</span>'+portrait(agents[2])+'<b>OpenCode</b><small>'+t('新会话','New session')+'</small></div>'+
    '<div class="question">'+prompt()+'<div>'+icon('file')+' orders.txt</div></div>'+
    '<div class="response">'+portrait(agents[2])+'<div><b>OpenCode</b><p>East=55,West=60</p></div></div>',
    list([[t('提交记录','Submission'),t('用原请求标识查找回执','Check the original receipt'),t('已找回','Recovered')],
      [t('事件时间线','Event timeline'),t('按序读取 7 页执行记录','Read 7 pages in order'),t('25 条事件','25 events')],
      [t('重新打开','Reopen'),t('从服务端历史读取结果','Load the saved result'),t('未重发','No resend')]]),
    list([[t('工具请求','Tool request'),t('四次请求超过审批期限','Four decisions expired'),t('已过期','Expired')],
      [t('过期后批准','Late approval'),t('两次后续操作均被拒绝','Both late decisions were rejected'),'HTTP 403'],
      [t('文件交付','File delivery'),t('检查归档和运行记录','Check the archive and run history'),t('0 份产物','0 artifacts')]]),
    '<div class="trail">'+agents.map(a=>portrait(a)).join('')+'<b>orders.txt</b></div>'+
    list([[t('初次实验','Original run'),t('三份候选答案独立判分','Three answers scored independently'),'3 / 3'],
      [t('固定条件复跑','Pinned rerun'),t('保留任务、候选和评分规则','Same task, candidates and grader'),'3 / 3']])+
      '<a class="tourlink" href="#workspace">'+t('拆解一次实验','Explore one experiment')+' ↓</a>',
    list([['Hermes · '+t('专用部署','Dedicated'),t('按项目和个人权限选择','Select by project and user'),t('原生','Native')],
      ['OpenCode · '+t('外部服务','External'),t('固定上游和部署版本','Pin a service and release'),t('原生','Native')],
      ['Pi · '+t('命令行','CLI'),t('隔离环境中的单轮文本任务','Single text turn in a sandbox'),t('插件','Plugin')]])+
      '<a class="tourlink" href="#directory">'+t('浏览全部接入方式','Browse integrations')+' ↓</a>'
  ];
  const notes=[
    ['带上选定的摘要、指令与文件，保留原会话。','Carry selected context and files into a separate session.'],
    ['即使回执丢失，也能核对任务是否已经受理。','Check whether the server already accepted the command.'],
    ['批准、拒绝和过期记录可以追溯。','Review decisions and expired approvals in the audit history.'],
    ['对照每个候选的回复、评分与用量。','Compare each response, grade and usage record.'],
    ['功能示意。部署清单由服务端和账号权限决定。','Illustration. Actual deployments depend on project permissions.']
  ];
  const link=route===4?'deploy/workbench/plugins.md':records+evidence[route]+'.json';
  node('#scene').innerHTML='<div class="screen-heading"><span>'+t('订单分析','Order analysis')+' / '+t(...tourLabels[route].slice(1))+'</span><span class="scene-tag">'+
    (route===4?t('配置示例','Example'):route===3?t('安装版实跑','Recorded run'):t('受控验证','Controlled test'))+'</span></div><h2>'+t(...titles[route])+
    '</h2><div class="scene-content">'+scenes[route]+'</div><div class="scene-foot"><span>'+t(...notes[route])+'</span><a href="'+source+link+'">'+
    (route===4?t('接入指南','Setup guide'):t('原始记录','Evidence'))+' ↗</a></div>';
}
node('#routes').addEventListener('click',e=>{
 const b=e.target.closest('[data-route]');if(!b)return;
 route=Number(b.dataset.route);drawTour();node('#routes [aria-pressed=true]').focus({preventScroll:true});
});
const features=[
 ['cloud','连接与部署','Connect & deploy','切换服务地址、项目与账号。查看运行时目录、部署版本和可用能力，区分自管实例与外部服务。','Switch sites, projects and identities. Inspect capabilities and versions on managed or external deployments.'],
 ['terminal','连续对话与交接','Chat & hand off','发指令、追问、取消，或选取摘要、原指令和附件交给另一个 Harness，在新会话里继续。','Send instructions, follow up or cancel. Hand selected context and attachments to another harness in a new session.'],
 ['file','附件与运行产物','Inputs & artifacts','上传输入文件，按任务核对产物、下载和导出。是否允许读写以及是否需要审批，取决于部署策略。','Attach inputs, inspect outputs and download verified files. Deployment policy controls file access and approval.'],
 ['sign','任务中心与审批','Tasks & approvals','查找运行中的任务，处理澄清与工具授权。断线后核对决定是否送达，查看操作与过期记录。','Find active work, answer questions and review tool requests. Reconcile decisions after a disconnect.'],
 ['folder','运行历史与恢复','History & recovery','按事件序号查看执行过程。回执丢失时查询原请求，重新登录后继续跟踪，支持重跑和归档。','Follow ordered events. Recover a missing receipt, reopen work after signing in, rerun or archive.'],
 ['compare','单任务对比','Side-by-side runs','固定输入，对照不同 Harness 或同一 Harness 的不同配置。查看候选回复、用量、产物和人工评审。','Hold input constant. Compare different harnesses or configurations, including replies, usage, outputs and reviews.'],
 ['book','数据集与批量评测','Datasets & batches','导入和复用任务集，固定版本并批量执行。检查失败样本、缺失评分和人审队列，再按相同条件复跑。','Import versioned tasks. Run a matrix, find failed samples and missing grades, review cases and repeat the experiment.'],
 ['pass','独立评分与报告','Grading & reports','对照预期文本、文件或代码检查结果。回看每份评分依据，导出本地报告和对比摘要。','Check expected text, files or code results. Inspect each verdict and export a local report or comparison summary.'],
 ['monitor','账号与项目权限','Identity & permissions','接入自有身份或外部 OIDC。按组织与项目分配权限，核对成员授权、任务操作和审批记录。','Use built-in or external OIDC. Scope access to a project and review membership changes, activity and approvals.'],
 ['folder','配置、技能与 MCP','Skills & MCP','核对模型、预加载技能版本和 MCP 工具。保存配置草稿，跟踪部署升级或回退。','Check the model, pinned skills and MCP tools. Save configuration drafts and track rollouts or rollbacks.'],
 ['compare','用量与项目预算','Usage & budgets','查看项目限额、执行与独立评分的预留费用和待结算记录。已知用量、预估成本与缺失数据分开呈现。','Review spending limits, reserved amounts and pending settlements. Distinguish known usage, estimates and missing data.'],
 ['file','数据保留与诊断','Retention & diagnostics','设置保留期限，清理前核对受影响的历史、附件、轨迹和报告。导出诊断包前可预览脱敏内容。','Set retention periods and review affected history, files, traces and reports before removal. Preview redacted diagnostics.']
];
const featureFiles=['project-deployments', 'session-branches', 'artifact-list', 'task-center', 'run-history', 'comparisons', 'experiments', 'experiment-report', 'audit', 'deployment-configuration', 'project-budget', 'retention-settings'];
function drawFeatures(){
 node('#capabilities').innerHTML=features.map(([i,z,e,p,q],index)=>'<article>'+icon(i)+'<h3><a href="'+source+'apps/desktop/src/renderer/'+featureFiles[index]+'.tsx" title="'+t('查看客户端源码','View desktop source')+'">'+t(z,e)+' <span aria-hidden="true">↗</span></a></h3><p>'+t(p,q)+'</p></article>').join('');
}
const groups=[['全部','All'],['原生驱动','Native'],['服务插件','HTTP'],['进程插件','Process'],['评测与观测','Evaluation tools']];
const directory=[
 [1,'Hermes','Hermes','持续对话、文件工作区与运行历史。','Conversations, workspace files and run history.','managed-host.md'],
 [1,'OpenClaw','OpenClaw','工具审批、产物回读与用量核对。','Tool approval, delivered files and usage checks.','openclaw.md'],
 [1,'OpenCode','OpenCode','专用部署或外部服务，支持会话交接。','Dedicated or provider-hosted, with handoff.','opencode.md'],
 [1,'Octop','Octop','服务线程、任务取消与跨部署交接。','Service threads, cancellation and handoff.','octop.md'],
 [2,'Dify','dify','Chatflow 或 Agent 应用，读取流式回答。','Streamed replies from a Chatflow or Agent app.','SSE'],
 [2,'Letta','letta','绑定独立 Agent，读取助手的最终消息。','Read the final message from a dedicated agent.','HTTP'],
 [2,'LangGraph · deepagents','langgraph','需先将图部署为 Agent Server。','Requires a graph deployed to Agent Server.','HTTP'],
 [2,'Mastra','mastra','调用指定 Agent 的文本生成接口。','Call a selected agent’s generation endpoint.','HTTP'],
 [2,'TrueForge','trueforge','指定独立会话，读取主线程完成事件。','Stream the main thread of a dedicated session.','SSE'],
 [2,'SOAT','soat','等待指定 Agent 的同步生成结果。','Wait for an agent generation to complete.','HTTP'],
 [2,'Haystack','haystack','需要 Hayhooks 提供对话接口。','Requires a chat-enabled Hayhooks pipeline.','HTTP'],
 [2,'Strands','strands','需部署 AG-UI 适配服务。','Requires a deployed AG-UI adapter.','AG-UI'],
 [2,'AG2','ag2','连接已启用 AG-UI 的团队服务。','Connect an AG-UI team service.','AG-UI'],
 [2,'CrewAI','crewai','需提供兼容 AG-UI 的执行端。','Requires an AG-UI execution endpoint.','AG-UI'],
 [2,'tRPC-Agent','trpc-agent','适用于已配置 AG-UI 路由的 Go 服务。','For a Go service exposing the AG-UI route.','AG-UI'],
 [2,'Microsoft Agent Framework','agent-framework','适用于已部署的 AG-UI Agent。','Requires a deployed AG-UI agent.','AG-UI'],
 [3,'Pi','pi','真实 CLI 已用受控模型响应验证。','Real CLI checked with a controlled model response.'],
 [3,'DeepSeek Harness · DSH','dsh','使用 headless 配置从标准输入读取任务。','Read the task from stdin in headless mode.'],
 [3,'OpenHarness','openharness','用 oh 的单次输出模式执行。','Use the oh single-output mode.'],
 [3,'CoPaw · QwenPaw','copaw','配置发送方与目标 Agent 后调用。','Configure sender and receiver agents.'],
 [3,'OpenHands','openhands','在独立工作区内以无界面模式执行。','Run headless inside a dedicated workspace.'],
 [3,'Goose','goose','单次任务，关闭本地会话保存。','One task without a saved CLI session.'],
 [3,'Cline','cline','关闭自动批准，需无交互完成。','Auto-approval off. Requires noninteractive completion.'],
 [3,'Aider','aider','消息模式执行，关闭自动提交。','Message mode with automatic commits off.'],
 [3,'Kilo Code','kilo-code','调用 kilo run，读取标准输出。','Use kilo run and capture standard output.'],
 [2,'OAO','oao','创建会话、等候异步任务并读取分页消息。','Start a session, poll its run and read paged messages.','HTTP'],
 [3,'@tencent-ai/agent-harness','tencent-harness','需独立的本机进程和已配置的 Unix 套接字。','Needs a dedicated process and a Unix socket.','RPC'],
 [3,'OpenWorkBuddy','openworkbuddy','调用独立 CLI，需自行核对上游使用许可。','External CLI. Check the upstream license before use.'],
 [3,'AutoGen','autogen','需提供已配置的 AgentChat 实例。','Requires a configured AgentChat instance.','SDK'],
 [3,'Semantic Kernel','semantic-kernel','需提供已配置的 Python Agent。','Requires a configured Python agent.','SDK'],
 [4,'WebArena · OSWorld · τ-bench','','网页、桌面与业务任务的评测环境。','Web, computer-use and transaction environments.'],
 [4,'AgentBench · AgentCompass · MASEval','','任务基准和多 Agent 评测。','Benchmarks and multi-agent evaluation.'],
 [4,'OpenLIT · ProofAgent','','观测与专项评测工具。','Observability and specialized evaluation.'],
 [4,'Kensa · PawBench · ClawBench · Arnes','','待核定具体上游、用例与数据协议。','Upstream targets and data formats require review.'],
 [4,'Harness2 · WorkBuddy-Bench','','优化和办公任务基准。','Optimization and office task benchmarks.']
];
let group=0;
function drawDirectory() {
  const word=node('#lookup').value.trim().toLowerCase();
  const matches=directory.filter(([n,label,id,z,e,kind])=>(!group || group===n) && [label,id,z,e,kind].join(' ').toLowerCase().includes(word));
  node('#groups').innerHTML=groups.map((pair,i)=>'<button data-kind="'+i+'" aria-pressed="'+(i===group)+'">'+t(...pair)+'</button>').join('');
  node('#match').textContent=matches.length?t('原生驱动处于预览阶段。插件模板用于单轮文本指令，除 Pi 受控测试外，其余上游仍待联调。评测工具仅列出分类。','Native drivers are in preview. Plugins support single text turns. Only Pi has a controlled upstream test. Evaluation tools are listed for reference.'):t('无匹配结果，试试其他关键词或分类。','No matches. Try another name or category.');
  node('#catalog').innerHTML=matches.map(([n,label,id,z,e,kind])=>{
    const target=n===1?kind:n<4?'plugins/'+id+'.json':'plugins.md';
    const badge=n===1?t('原生预览','Native'):n===2?kind:n===3?(kind||'CLI'):t(...groups[n]);
    const link=n===1?t('部署指南','Setup'):n<4?t('查看模板','Manifest'):t('查看说明','Scope');
    return '<article><div class="catalog-head"><b>'+label+'</b><small>'+badge+'</small></div><p>'+t(z,e)+'</p><a href="'+source+'deploy/workbench/'+target+'">'+link+' ↗</a></article>';
  }).join('');
}
node('#groups').addEventListener('click',e=>{
 const b=e.target.closest('[data-kind]');if(!b)return;
 group=Number(b.dataset.kind);drawDirectory();node('#groups [aria-pressed=true]').focus({preventScroll:true});
});
node('#lookup').addEventListener('input',drawDirectory);
localize();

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
node('.window').addEventListener('click', event=>{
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
  document.title=t('Harniqo Desktop · 多 Agent 桌面工作台','Harniqo Desktop · One task. Many agents.');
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
  render();showCode();
}
lang.addEventListener('click',()=>{
  en=!en;
  const u=new URL(location.href);
  if(en) u.searchParams.set('lang','en'); else u.searchParams.delete('lang');
  if(location.protocol!=='file:') history.replaceState(null,'',u);
  localize();
});
localize();

import { createHash } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import { harnessLabel, isHarness, isPluginHarness } from '@harniqo/client/harness-id';
import { SmokeFailure } from './policy';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const digest = /^[a-f0-9]{64}$/u;

export function localSite(env: NodeJS.ProcessEnv) {
  return !!env.NODE_EXTRA_CA_CERTS && env.HARNIQO_SMOKE_LOGIN_ORIGIN === 'http://127.0.0.1:10056'
    && env.HARNIQO_SMOKE_API_ORIGIN === 'https://127.0.0.1:10057'
    && env.HARNIQO_SMOKE_LOGIN_ISSUER === 'https://127.0.0.1:10055/realms/company'
    && env.HARNIQO_SMOKE_LOGIN_CLIENT_ID === 'company-native';
}

const summary='24\n\nRecheck 17 + 8. Reply with digits only.';
const sitePrompt='Return the sum of 17 and 7 as digits.';
const siteSummary='24\n\nAdd 1 to the number above. Reply with digits only.';
const question='Double the quoted number. Reply with digits only.';
const quotedInstruction='【引用的回复】\n25\n\n【本次指令】\n'+question;
function offerHash(from:string,to:string,id:string) {
  return createHash('sha256').update(JSON.stringify([from,to,id,summary])).digest('hex');
}
function connectionHash(from:string,to:string,id:string) {
  return createHash('sha256').update(JSON.stringify(['connect',from,to,id])).digest('hex');
}

export function siteBinding(env:NodeJS.ProcessEnv) {
  const {HARNIQO_SMOKE_LOGIN_ORIGIN:login,HARNIQO_SMOKE_LOGIN_ISSUER:issuer,
    HARNIQO_SMOKE_LOGIN_CLIENT_ID:client,HARNIQO_SMOKE_API_ORIGIN:api}=env;
  const platform=URL.parse(login??''),identity=URL.parse(issuer??''),endpoint=URL.parse(api??'');
  if(!platform || !identity || !endpoint || !client?.trim() || localSite(env) ||
     !['http:','https:'].includes(platform.protocol) || platform.origin!==login ||
     endpoint.protocol!=='https:' || endpoint.origin!==api || identity.protocol!=='https:' ||
     identity.username || identity.password || identity.search || identity.hash ||
     identity.hostname!==platform.hostname || endpoint.hostname!==platform.hostname) return;
  return [login,issuer,client,api];
}

// Pin each action to its site. Audit needs the original manifest digest as
// well as a separate confirmation. Normal project permissions still apply.
function confirmedSiteAction(env:NodeJS.ProcessEnv,phase:string,from:string,to:string,source:{id:string;sha:string}|undefined,
  orders:boolean,confirmation?:string) {
  const site=siteBinding(env);
  if(!site) return false;
  const binding=[...site,from,to];
  if(orders) {
    if(!['save','start','read'].includes(phase) || (phase==='save')!==!source) return false;
    const pin=['orders-v1',phase,...binding,...(source?[source.id,source.sha]:[])];
    return createHash('sha256').update(JSON.stringify(pin)).digest('hex')===confirmation;
  }
  if(!source||!['offer','accept','trace','followup','reopen','audit'].includes(phase)) return false;
  binding.push(source.id);
  const pin=phase==='audit' ? ['site-audit-v1',...binding,source.sha]
    : ['site-handoff-v1',phase,...binding,sitePrompt,siteSummary,quotedInstruction];
  return createHash('sha256').update(JSON.stringify(pin)).digest('hex')===(phase==='audit'?confirmation:source.sha);
}

// Each invocation has one privilege. Only a separately confirmed, pinned
// experiment may start. Reading a report cannot publish or submit work.
export function mixedDrill(env:NodeJS.ProcessEnv) {
  const value=env.HARNIQO_SMOKE_MIXED_DRILL;
  if(value===undefined) return;
  const [mode='',native,plugin,pluginId,...ref]=value.split(':');
  const orders=mode.startsWith('orders-');
  const site=orders||mode.startsWith('site-');
  const phase=orders?mode.slice(7):site?mode.slice(5):mode;
  const confirmation=orders?ref.pop():ref[2];
  const nativeId=env.HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID;
  const arity=site&&phase==='audit'?3:2;
  const source=ref.length===arity && uuid.test(ref[0]!) && digest.test(ref[1]!) ? {id:ref[0]!,sha:ref[1]!} : undefined;
  const quotation=phase==='followup'||phase==='reopen';
  const handoff=phase==='connect' || phase==='offer' || phase==='accept' || phase==='trace'||quotation;
  if(env.HARNIQO_SMOKE!=='1' || env.HARNIQO_SMOKE_EXPECT_PACKAGED!=='1' ||
    (!handoff && phase!=='save' && phase!=='start' && phase!=='read' && phase!=='audit') ||
    ((orders||!site) && (phase==='save'||phase==='offer') ? ref.length!==0 : !source) ||
    !isHarness(native) || isPluginHarness(native) || !isPluginHarness(plugin) ||
    !nativeId || !uuid.test(nativeId) || !pluginId || !uuid.test(pluginId) || nativeId===pluginId ||
    ((orders||handoff||phase==='audit') && (native!=='openclaw' || plugin!=='plugin-langgraph' || (!site&&!localSite(env)))) ||
    (site && !confirmedSiteAction(env,phase,nativeId,pluginId,source,orders,confirmation)) ||
    (!site && handoff && source && source.sha!==(quotation
      ? createHash('sha256').update(JSON.stringify([phase,nativeId,pluginId,source.id,quotedInstruction])).digest('hex')
      : (phase==='connect'?connectionHash:offerHash)(nativeId,pluginId,source.id))) ||
    Object.keys(env).some(k=>k.startsWith('HARNIQO_SMOKE_') &&
      (k.endsWith('_DRILL') && k!=='HARNIQO_SMOKE_MIXED_DRILL' ||
       k.startsWith('HARNIQO_SMOKE_HARNESS_') && k!=='HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID' ||
       k==='HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED'))) throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  return {phase,site,orders,nativeId,pluginId,source,targets:[
    {id:nativeId,harness:native,label:harnessLabel(native)},
    {id:pluginId,harness:plugin,label:harnessLabel(plugin)},
  ]};
}

type Fixture=NonNullable<ReturnType<typeof mixedDrill>>;
type Step='PREVIEW'|'PUBLISH'|'PLAN'|'SAVE'|'OPEN'|'START'|'REPORT'|'COMPARE'|'REPLY'|'EXPORT';
const prompt='Return the sum of 17 and 8 as digits.';
const ordersPrompt='读取附件 orders.txt。仅统计 paid 订单的 amount，按地区求和。只回复一行，格式为 East=整数,West=整数。';
const ordersAnswer='East=55,West=60';

// A text-only trial can still require the deployment's approval capability.
// Check the visible preflight rows independently. Never authorize a tool here.
export function mixedApprovals(pins:{required_capabilities:string[];capabilities:string[];approval_enabled:boolean}[],
  rows:string[],summary:string,orders=false) {
  if(pins.length!==2||rows.length!==pins.length) throw Error();
  let count=0;
  for(const [i,pin] of pins.entries()) {
    if(orders && i===1) {
      if(rows[i]!=='文件读写能力不足'||pin.capabilities.includes('files')) throw Error();
      continue;
    }
    if(orders&&!pin.capabilities.includes('files')) throw Error();
    const required=pin.required_capabilities.includes('tool_approval');
    if(required&&(!pin.approval_enabled||!pin.capabilities.includes('tool_approval'))) throw Error();
    if(rows[i]!== (required?'可执行 · 部署要求审批能力':'可执行')) throw Error();
    if(required) count++;
  }
  if(summary!==(orders?'可执行 1 · 不兼容 1':'可执行 2 · 不兼容 0')+' · 要求审批 '+count) throw Error();
  return count;
}

// Serialized into the installed renderer. Exercise the visible controls and
// their normal IPC handlers. Do not call a second API to fill missing results.
async function exercise(checkApprovals:typeof mixedApprovals,{targets,source,site,orders}:Fixture,step:Step,index:number,
  prompt:string,expected:string) {
  const name=orders?'Harniqo orders':'Mixed text';
  const eligible=orders?1:2;
  const fileSha='0fac033f71991e63a140b44ac84aeb7d8d10a730053dd55cc0d5fff814088a97';
  const wait=async<T>(read:()=>T,timeout=15000)=>{
    const until=performance.now()+timeout;
    do {
      const value=read();
      if(value) return value;
      await new Promise(resolve=>setTimeout(resolve,75));
    } while(performance.now()<until);
    throw Error();
  };
  const panel=await wait(()=>document.querySelector<HTMLDetailsElement>('details.datasets'));
  if(!panel.open) panel.querySelector('summary')!.click();
  const all=(root:ParentNode,query:string)=>Array.from(root.querySelectorAll<HTMLElement>(query));
  const click=async(label:string,root:ParentNode=panel)=>{
    const button=await wait(()=>all(root,'button:enabled').find(b=>b.textContent?.trim()===label));
    if(!navigator.userActivation.isActive) throw Error();
    button.click();
  };
  if(step==='PREVIEW') {
    await wait(()=>panel.querySelector(':scope > .comparison-history'));
    await click(orders?'载入 20 项示例':'载入单题纯文本示例');
    const input=await wait(()=>panel.querySelector<HTMLTextAreaElement>(':scope > fieldset textarea'));
    const data=JSON.parse(await wait(()=>input.value)),task=data.tasks[0];
    if(data.license!=='MIT'||task.require_approval||task.verifier.kind!=='exact_text'||task.verifier.expected!==expected)
      throw Error();
    if(orders) {
      if(data.name!=='Harniqo Starter 20'||task.id!=='orders'||task.files.length!==1||
        task.files[0].filename!=='orders.txt'||task.files[0].sha256!==fileSha||task.files[0].size_bytes!==89) throw Error();
      const subset=JSON.stringify({name,license:data.license,confidential:true,tasks:[{...task,prompt}]});
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,subset);
      input.dispatchEvent(new Event('input',{bubbles:true}));
    } else if(data.name!==name||!data.confidential||data.tasks.length!==1||task.prompt!==prompt||
      task.id!=='sum'||task.files.length) throw Error();
    await click('校验并预览');
    return;
  }
  if(step==='PUBLISH') {
    const preview=await wait(()=>panel.querySelector(':scope > fieldset > section'));
    if(!preview.textContent?.includes(name+' · v1 · 1 项') || !preview.textContent.includes('保密，仅维护者可预览')
      || preview.querySelector('pre')?.textContent!==prompt ||
      (orders&&!preview.textContent.includes('orders.txt · 89 字节 · '+fileSha))) throw Error();
    if(preview.textContent.includes('打开已发布版本 v1')) {
      await click('打开已发布版本 v1',preview);
    } else {
      if(!panel.textContent?.includes('项目还没有已发布的任务集。')) throw Error();
      preview.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
      await click('发布任务集 v1',preview);
    }
    return;
  }
  if(step==='PLAN') {
    const form=await wait(()=>panel.querySelector('.experiment-editor > fieldset'));
    if(form.querySelector('input:checked') || form.querySelector('select')!.value!=='exploratory') throw Error();
    for(const {id,label} of targets) {
      const input=form.querySelector<HTMLInputElement>('input[type=checkbox][value="'+id+'"]:enabled');
      if(!input?.parentElement?.textContent?.endsWith(' · '+label)) throw Error();
      if(id===targets[0]!.id) {input.click();continue;}
      // Exercise the batch picker with a single pinned deployment. Never add an unrelated target.
      const search=form.querySelector<HTMLInputElement>('input[type=search]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search,id);
      search.dispatchEvent(new Event('input',{bubbles:true}));
      await wait(()=>all(form,'.experiment-targets input').length===1&&input.isConnected&&!input.checked);
      await click('添加匹配部署（1）',form);
      await wait(()=>input.checked);
    }
    const repeat=all(form,'input[type=number]').find(e=>e.parentElement?.textContent?.includes('重复次数'))!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(repeat,'1');
    repeat.dispatchEvent(new Event('input',{bubbles:true}));
    await click('预检实验');
    return;
  }
  if(step==='OPEN') {
    await click('查看项目实验');
    const button=await wait(()=>all(panel,'button:enabled').find(b=>b.textContent?.endsWith(' · 可执行 '+eligible+'/2 · '+source!.id)));
    button.click();
    return;
  }
  const plan=await wait(()=>panel.querySelector('.experiment-matrix'));
  const summary=plan.textContent!;
  const pins=all(plan,':scope > details > details > pre').map(p=>JSON.parse(p.textContent!));
  const id=summary.match(/实验 ID · ([a-f0-9-]{36})/u)?.[1];
  const sha=summary.match(/清单 SHA-256 · ([a-f0-9]{64})/u)?.[1];
  if(!id || !sha || (source && (id!==source.id || sha!==source.sha))
    || !summary.includes(name+' · v1 · 探索实验') || !summary.includes('1 项任务 × 2 个候选 × 1 次重复，共 2 项试验')
    || !summary.includes('未启用自动重试')
    || !summary.includes('最大并发 1 /') || !summary.includes('实验最多 2 次运行')
    || pins.length!==2 || targets.some((t,i)=>pins[i].harness!==t.harness || pins[i].deployment_id!==t.id)) throw Error();
  const approvalCount=checkApprovals(pins,
    all(plan,'table[aria-label="计划试验明细"] > tbody > tr > td:nth-child(5)').map(td=>td.textContent!),
    all(plan,':scope > p').find(p=>p.textContent?.startsWith('可执行 '))?.textContent??'',orders);
  if(step==='SAVE') {
    await click('确认保存实验');
    await wait(()=>panel.textContent?.includes('已保存实验清单 · '+id));
    return {id,sha,approvalCount};
  }
  const progress=()=>panel.querySelector('.experiment-execution')?.textContent;
  if(step==='START') {
    // Prove every eligible candidate has an independent target before
    // the paid smoke step. A preview or an interactive heartbeat is insufficient.
    const slots=await wait(()=>{
      const rows=all(panel,'.experiment-execution .workspace-readiness li');
      return rows.length===eligible ? rows : undefined;
    });
    const availability=slots.map((row,i)=>{
      if(row.dataset.deployment!==targets[i]!.id || !row.textContent?.includes('需要 1 个')) throw Error();
      if(orders&&(!row.textContent.includes('含文件任务 1 个')||row.querySelector('strong'))) throw Error();
      if(row.dataset.mode==='managed' && i===0 && row.textContent.includes('按需创建')) return 'managed';
      const count=Number(row.dataset.ready);
      if(row.dataset.mode!=='dedicated'||!Number.isSafeInteger(count)||count<1 ||
         !row.textContent.includes('已就绪 '+count+' 个')) throw Error();
      return count;
    });
    const grades=all(panel,'.experiment-execution .grading-readiness [data-required]');
    const graders=Number(grades[0]?.dataset.available);
    if(grades.length!==1 || grades[0]!.dataset.required!==String(eligible) || !Number.isSafeInteger(graders) || graders<eligible ||
      !grades[0]!.textContent?.includes('文本匹配 · 最多需要 '+eligible+' 个 · 预计可用 '+graders+' 个')) return {gradingUnavailable:true};
    await click('启动实验');
    await wait(()=>progress()?.includes('将按清单派发 '+eligible+' 项试验'));
    await click('确认启动实验');
    // A lost command reply and a failed immediate read put the first
    // automatic read 15s away. Allow for all three requests, never reclick.
    await wait(()=>/^(执行中|执行结束) · 计划 2/u.test(progress()??''),45000);
    return {id,sha,availability,graders,approvalCount};
  }
  if(step==='REPORT') {
    await wait(()=>progress()?.includes('执行结束 · 计划 2 · 运行成功 '+eligible) &&
      (!orders||progress()?.includes('不兼容 1'))&&
      progress()?.includes('评分异常 0 · 待出分 0 · 缺少评分 0'));
    await click('查看实验报告');
    const rates=await wait(()=>panel.querySelector('table[aria-label="首次与最终结果"]'));
    return all(rates,'tbody tr').map(r=>all(r,'th,td').slice(0,4).map(c=>c.textContent));
  }
  const checkedInput=(container:Element)=>{
    if(!orders) return all(container,'p').some(p=>p.textContent==='指令与冻结任务一致');
    const files=container.querySelector<HTMLDetailsElement>('details.trial-input-check');
    if(!files) return false;
    files.open=true;
    const entries=all(files,'li');
    return files.querySelector('summary')?.textContent==='指令和附件清单与冻结任务一致 · 1 个文件'&&
      entries.length===1&&entries[0]!.querySelector('bdi')?.textContent==='orders.txt'&&
      entries[0]!.textContent?.includes(' · 89 字节')&&entries[0]!.querySelector('code')?.textContent===fileSha;
  };
  if(step==='COMPARE') {
    await click('对照同题回复');
    const columns=await wait(()=>{
      const cards=all(panel,'.report-replies .reply-columns article');
      return cards.length===2 && cards.slice(0,eligible).every(card=>card.querySelector(':scope > pre'))?cards:undefined;
    });
    return columns.map((card,i)=>{
      const answer=card.querySelector(':scope > pre')?.textContent;
      const labels=all(card,':scope > p').map(e=>e.textContent!);
      const label=card.querySelector('h5')?.textContent;
      if(card.dataset.ordinal!==String(i+1)||label!==pins[i].name+' · '+targets[i]!.label) throw Error();
      if(i>=eligible) {
        if(card.querySelector('pre,.trial-input-check')||!labels.includes('未派发 · 文件读写能力不足')||
          !labels.includes('不兼容 · 未计入交付')||labels.some(s=>s.startsWith('主评分 · '))) throw Error();
        return {excluded:label};
      }
      const passed=answer?.trim()===expected;
      if(!answer||card.querySelector('details pre')?.textContent!==prompt||
        !checkedInput(card)||!labels.includes('回复与主评分原件一致')||
        !labels.includes(passed?'评分通过 · 交付已核验':'任务未通过 · 未计入交付')||
        !labels.includes(passed?'主评分 · 通过 · 1 分':'主评分 · 未通过 · 0 分')) throw Error();
      return answer;
    });
  }
  if(step==='EXPORT') {
    const label='导出对账报告和评分原件';
    const controls=all(panel,'button').find(b=>b.textContent===label)!.parentElement!;
    await click(label,controls);
    // Only return a bounded outcome from this block. Other report actions
    // can have their own status and alert messages on screen.
    return await wait(()=>{
      const status=controls.querySelector('[role=status]')?.textContent;
      const error=controls.querySelector('[role=alert]')?.textContent;
      if(status?.startsWith('已保存对账报告和 2 份评分原件')) return 'saved';
      if(status==='已取消保存。') return 'cancelled';
      if(error?.startsWith('报告或轨迹已变化')) return 'changed';
      if(error?.startsWith('未能核对全部评分原件')) return 'mismatch';
      if(error?.startsWith('无法保存文件夹')) return 'filesystem';
      return error?'failed':undefined;
    },site?60000:15000);
  }
  const rows=all(panel,'table[aria-label="报告试验明细"] > tbody');
  if(rows.length!==2) throw Error();
  const row=rows[index]!;
  const candidateName=pins[index].name+' · '+targets[index]!.label;
  const cells=all(row,':scope > tr:first-child > td').map(c=>c.textContent);
  // A confidential dataset publishes the position only, even to its author.
  if(cells[1]!=='保密任务 1 / '+candidateName+' / 1') throw Error();
  await click('查看试验 '+(index+1),row);
  const view=await wait(()=>all(row,'summary').find(s=>s.textContent==='指令与回复'));
  view.click();
  const [task,answer]=all(view.parentElement!,'pre').map(e=>e.textContent);
  const checks=all(view.parentElement!,'p').map(p=>p.textContent);
  if(task!==prompt || !answer || answer==='暂无文本回复'||
    !checkedInput(view.parentElement!)||!checks.includes('回复与主评分原件一致')) throw Error();
  const passed=answer.trim()===expected;
  const label=passed?'评分通过':'任务未通过';
  if(cells[2]!==label || cells[3]!==label || cells[4]!== (passed?'交付已核验':'未计入交付')) throw Error();
  const texts=(root:ParentNode)=>all(root,'p').map(e=>e.textContent!);
  const get=(root:ParentNode,prefix:string)=>texts(root).find(p=>p.startsWith(prefix))?.slice(prefix.length);
  const detail=row.querySelector('.report-detail')!;
  const grade=get(detail,'主评分 · ');
  if(!grade?.startsWith(passed?'通过 · 1 分 · ':'未通过 · 0 分 · ')) throw Error();
  await click('查看评分证据',detail);
  const file=await wait(()=>detail.querySelector('.verification-file > div'));
  if(file.querySelector('strong')?.textContent!=='归档已核对 · '+Number(passed)+' 分') throw Error();
  const attempt=get(detail,'首次 Attempt · ');
  const trial=get(detail,'试验 ID · ');
  if(get(file,'试验 ID · ')!==trial || get(file,'候选执行 ID · ')!==attempt || get(file,'清单 SHA-256 · ')!==sha)
    throw Error();
  return {name:candidateName,harness:pins[index].harness,passed,answer,trial,attempt,run:get(detail,'Run · '),
    grade:grade.split(' · ').at(-1),archive:get(file,'归档 SHA-256 · '),output:get(file,'回复 SHA-256 · ')};
}

type Row={name:string;harness:string;passed:boolean;answer:string;trial:string;attempt:string;run:string;
  grade:string;archive:string;output:string};

export function checkedResults(rows:Row[],rates:string[][],excluded?:string) {
  if(rows.length!==(excluded?1:2) || !['trial','attempt','run','grade','archive'].every(k=>{
    const values=rows.map(row=>row[k as keyof Row]);
    return new Set(values).size===rows.length && values.every(v=>typeof v==='string' && (k==='archive'?digest:uuid).test(v));
  })) throw new SmokeFailure('HARNESS_MIXED_BINDING');
  const ratio=(n:number,d:number)=>d ? n+' / '+d+' · '+(100*n/d)+'%' : '无有效样本（0 / 0）';
  const names=['全部',...rows.map(row=>row.name)];
  if(excluded) names.push(excluded);
  const expected=names.flatMap((name,i)=>{
    const total=i?1:2;
    const valid=i?rows.slice(i-1,i):rows;
    const passed=valid.filter(row=>row.passed).length;
    return ['首次','最终'].map(stage=>[name+' · '+stage,ratio(passed,valid.length),ratio(passed,total),ratio(valid.length,total)]);
  });
  if(JSON.stringify(rates)!==JSON.stringify(expected)) throw new SmokeFailure('HARNESS_MIXED_RATES');
  return rows.map(({answer,name,...record})=>{
    if(createHash('sha256').update(answer).digest('hex')!==record.output || record.passed!==(answer.trim()===(excluded?ordersAnswer:'25')))
      throw new SmokeFailure('HARNESS_MIXED_OUTPUT');
    return record;
  });
}

// Each step runs in the installed window. Only the two send steps may
// submit, and neither follows a Run from a different deployment.
type HandoffStep='REVIEW'|'CONNECT'|'OPEN'|'SOURCE'|'QUOTE'|'RECEIVE'|'TRACE'|'FOLLOWUP'|'REOPEN';
async function exerciseHandoff({pluginId,nativeId,source}:Fixture,step:HandoffStep,id:string,prompt:string,summary:string,
  question:string,quotedInstruction:string) {
  const wait=async<T>(read:()=>T,ms=12000)=>{
    const until=performance.now()+ms;
    do {
      const value=read();
      if(value) return value;
      await new Promise(resolve=>setTimeout(resolve,60));
    } while(performance.now()<until);
    throw Error();
  };
  const selected=()=>document.querySelector<HTMLSelectElement>('#harness-deployment')?.value;
  const editor=()=>document.querySelector<HTMLTextAreaElement>('#harness-input')!;
  const section=()=>document.querySelector<HTMLElement>('.session-branches')!;
  const change=(area:HTMLTextAreaElement,text:string)=>{
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(area,text);
    area.dispatchEvent(new Event('input',{bubbles:true}));
  };
  const click=async(container:ParentNode,label:string)=>{
    const button=await wait(()=>Array.from(container.querySelectorAll<HTMLButtonElement>('button:enabled'))
      .find(b=>b.textContent?.trim()===label && b.checkVisibility()));
    if(!navigator.userActivation.isActive) throw Error();
    button.click();
  };
  const ready=async(run:string)=>wait(()=>selected()===pluginId && editor()?.value===summary &&
    section()?.textContent?.includes(run) && section().textContent?.includes('OpenClaw → 插件 · langgraph') &&
    !document.querySelector('.command-form input:checked') && document.querySelector('#harness-submit:enabled'));
  const result=async(input:string,reply:string,previous?:string)=>{
    const view=await wait(()=>{
      const current=document.querySelector<HTMLElement>('.workbench-run[data-run-state="succeeded"][data-run-read-state="loaded"]');
      return current && current.dataset.runId!==previous ? current : undefined;
    },65000);
    if(!view.dataset.runId || view.querySelector('.workbench-turn p')?.textContent!==input ||
      view.querySelector('.workbench-reply p')?.textContent!==reply) throw Error();
    return view;
  };
  if(step==='REVIEW'||step==='CONNECT'||step==='OPEN') {
    if(selected()!==nativeId || editor()?.value!=='' || id!==source?.id) throw Error();
    const panel=await wait(()=>document.querySelector<HTMLDetailsElement>('details.project-deployments'));
    const target=()=>Array.from(panel.querySelectorAll<HTMLButtonElement>('.project-deployment-list button'))
      .find(b=>b.querySelector('small')?.textContent===pluginId);
    if(step==='REVIEW') {
      if(!panel.open) panel.querySelector('summary')!.click();
      const row=await wait(target);
      if(!row.checkVisibility() || !row.textContent?.includes('待接入')) throw Error();
      row.click();
    }
    const details=await wait(()=>panel.querySelector<HTMLElement>('[aria-label="所选部署的管理设置"]'));
    const card=await wait(()=>details.querySelector<HTMLElement>('.external-connection'));
    if(target()?.getAttribute('aria-pressed')!=='true' || !details.textContent?.includes(id) ||
      card.querySelector('h4')?.textContent!=='插件 · langgraph · '+(step==='OPEN'?'已接入':'待接入')) throw Error();
    if(step==='CONNECT') {
      await click(card,'确认接入');
      await wait(()=>panel.querySelector('.external-connection h4')?.textContent==='插件 · langgraph · 已接入');
    } else if(step==='OPEN') {
      await click(card,'前往指令');
      await wait(()=>selected()===pluginId && editor()?.value==='' && !editor().disabled &&
        document.querySelector('[data-history-state="loaded"]'));
      if(document.querySelector('[data-history-run-id]')) throw Error();
    }
    return id;
  }
  if(selected()!==(step==='SOURCE'||step==='QUOTE'?nativeId:pluginId) || editor()?.value!=='') throw Error();
  if(step==='FOLLOWUP'||step==='REOPEN') {
    if(step==='FOLLOWUP') {
      const first=await result(summary,'25');
      if(first.dataset.runId!==id) throw Error();
      await click(first,'引用这条回复');
      const quote=await wait(()=>document.querySelector<HTMLTextAreaElement>('#reply-quote'));
      if(quote.value!=='25'||editor().value||document.querySelector('#harness-submit:enabled')) throw Error();
      change(editor(),question);
      await wait(()=>document.querySelector('.reply-quote pre')?.textContent===quotedInstruction);
      await click(editor().form!,'下发指令');
    }
    const last=await result(quotedInstruction,'50',step==='FOLLOWUP'?id:undefined);
    if((step==='REOPEN' && last.dataset.runId!==id) || editor().value || document.querySelector('#reply-quote')) throw Error();
    return last.dataset.runId!;
  }
  if(step==='QUOTE') {
    const view=await result(prompt,'24');
    if(view.dataset.runId!==id) throw Error();
    await click(view,'选择交接目标');
    const form=await wait(()=>document.querySelector<HTMLElement>('.branch-create'));
    const choice=form.querySelector('select')!,area=form.querySelector('textarea')!;
    if(form.querySelector('bdi')?.textContent!==id || area.value || form.querySelector('input:checked')
      || !Array.from(choice.options).some(o=>o.value===pluginId && !o.disabled && o.textContent?.includes('插件 · langgraph'))) throw Error();
    choice.value=pluginId;
    choice.dispatchEvent(new Event('change',{bubbles:true}));
    await click(form,'将回复填入摘要');
    await wait(()=>area.value==='24');
    change(area,area.value+summary.slice(2));
    if(choice.value!==pluginId || form.querySelector('input:checked')) throw Error();
    await click(form,'预留并打开交接');
    await ready(id);
    return id;
  }
  if(step==='TRACE') {
    const view=await result(summary,'25');
    await click(section(),'会话分支');
    const row=await wait(()=>Array.from(section().querySelectorAll('.branch-row')).find(r=>r.textContent?.includes(id)));
    await click(row,'打开交接');
    await wait(()=>section().querySelector('details')?.textContent?.includes(summary) && section().textContent?.includes('已下发'));
    if(editor().value || document.querySelector('#harness-submit:enabled')) throw Error();
    return view.dataset.runId!;
  }
  if(document.querySelector('[data-history-run-id]')) throw Error();
  if(step==='SOURCE') {
    change(editor(),prompt);
    await wait(()=>editor().value===prompt && document.querySelector('#harness-submit:enabled'));
  } else {
    await click(section(),'打开待发送交接');
    await ready(id);
  }
  await click(editor().form!,'下发指令');
  const view=step==='SOURCE'?await result(prompt,'24'):await result(summary,'25');
  return view.dataset.runId!;
}

export async function inspectMixed(window:BrowserWindow,fixture:Fixture) {
  if(fixture.phase==='connect'||fixture.phase==='offer'||fixture.phase==='accept'||fixture.phase==='trace'||
    fixture.phase==='followup'||fixture.phase==='reopen') {
    const phase=fixture.phase;
    const check=async(step:HandoffStep,id=''):Promise<string>=>{
      try {
        const args=JSON.stringify([fixture,step,id,fixture.site?sitePrompt:prompt,
          fixture.site?siteSummary:summary,question,quotedInstruction]);
        const run=await window.webContents.executeJavaScript('('+exerciseHandoff.toString()+')(...'+args+')',true);
        if(!uuid.test(run)) throw Error();
        return run;
      } catch {throw new SmokeFailure('HARNESS_HANDOFF_'+step);}
    };
    if(phase==='connect') {
      for(const step of ['REVIEW','CONNECT','OPEN'] as const) await check(step,fixture.source!.id);
      return {phase,...fixture.source};
    }
    if(phase==='offer') {
      const id=fixture.site?fixture.source!.id:await check('SOURCE');
      await check('QUOTE',id);
      if(fixture.site) return {phase,id};
      return {phase,id,sha:offerHash(fixture.nativeId,fixture.pluginId,id)};
    }
    const id=fixture.source!.id;
    const steps={accept:'RECEIVE',trace:'TRACE',followup:'FOLLOWUP',reopen:'REOPEN'} as const;
    return {phase,id,run:await check(steps[phase],id)};
  }
  const step=async(action:Step,index=0)=>{
    try {
      const args=JSON.stringify([fixture,action,index,fixture.orders?ordersPrompt:prompt,fixture.orders?ordersAnswer:'25']);
      return await window.webContents.executeJavaScript('('+exercise.toString()+')('+mixedApprovals.toString()+',...'+args+')',true);
    } catch { throw new SmokeFailure('HARNESS_MIXED_'+action+'_'+index); }
  };
  if(fixture.phase==='save') {
    for(const action of ['PREVIEW','PUBLISH','PLAN'] as const) await step(action);
    return {phase:'save',...await step('SAVE')};
  }
  await step('OPEN');
  if(fixture.phase==='start') {
    const result=await step('START');
    if(result.gradingUnavailable) throw new SmokeFailure('HARNESS_MIXED_GRADING_UNAVAILABLE');
    return {phase:'start',...result};
  }
  const rates=await step('REPORT');
  const columns=await step('COMPARE');
  const details:Row[]=[await step('REPLY',0)];
  if(!fixture.orders) details.push(await step('REPLY',1));
  if(details.some((row,i)=>row.answer!==columns[i])) throw new SmokeFailure('HARNESS_MIXED_COLUMNS');
  const rows=checkedResults(details,rates,fixture.orders?columns[1].excluded:undefined);
  if(fixture.phase==='audit') {
    window.show();
    const outcome=await step('EXPORT');
    if(outcome!=='saved') {
      const code=['cancelled','changed','mismatch','filesystem'].find(v=>v===outcome)??'failed';
      throw new SmokeFailure('HARNESS_MIXED_EXPORT_'+code.toUpperCase());
    }
  }
  return {phase:fixture.phase,...fixture.source,compared:true,rows,
    ...(fixture.orders?{fileMatched:true,excluded:{harness:'plugin-langgraph',reason:'files'}}:{})};
}

export function localPicker(env:NodeJS.ProcessEnv,platform:NodeJS.Platform,packaged:boolean) {
  const value=env.HARNIQO_SMOKE_LOCAL_PICKER;
  if(value===undefined) return;
  if(packaged && !Object.keys(env).some(name=>name.startsWith('HARNIQO_SMOKE_') &&
    !['HARNIQO_SMOKE_PROFILE','HARNIQO_SMOKE_EXPECT_PACKAGED','HARNIQO_SMOKE_LOCAL_PICKER'].includes(name))) {
    if(platform==='linux' && value==='1') return {type:'file'} as const;
    if(platform==='linux' && value==='folder') return {type:'folder'} as const;
    const pin=/^folder:([a-f0-9]{64})$/u.exec(value)?.[1];
    if(pin && (platform==='darwin'||platform==='linux')) return {type:'folder',pin} as const;
  }
  throw new SmokeFailure('REPORT_PICKER_CONFIGURATION_INVALID');
}

type FolderRow=Pick<Row,'grade'|'archive'|'output'|'passed'>;

export function validateFolderReceipt({sha,rows}:{sha:string;rows:FolderRow[]},pin?:string) {
  if(!digest.test(sha)||rows.length!==2||rows[0]!.grade===rows[1]!.grade||rows[0]!.archive===rows[1]!.archive||
     rows.some(r=>!uuid.test(r.grade)||!digest.test(r.archive)||!digest.test(r.output)||typeof r.passed!=='boolean')) throw Error();
  if(pin===undefined) {
    // The existing Linux fixture deliberately fails the first candidate.
    if(rows[0]!.passed||!rows[1]!.passed) throw Error();
    return;
  }
  const input=['site-folder-v1',sha,rows.map(r=>[r.grade,r.archive,r.output,r.passed])];
  if(createHash('sha256').update(JSON.stringify(input)).digest('hex')!==pin) throw Error();
}

// Launched with an empty profile and no workbench or model credentials.
// Only report the visible manifest, score identities and digests.
export async function inspectAuditFolder(window:BrowserWindow,pin?:string) {
  window.show();
  async function inspect(pickerTimeout:number) {
    const reader=document.querySelector('.local-reader')!;
    const wait=async<T>(get:()=>T,timeout=18000)=>{
      const until=performance.now()+timeout;
      do {
        const value=get();
        if(value) return value;
        if(reader.querySelector('[role=alert]')) break;
        await new Promise(resolve=>setTimeout(resolve,50));
      } while(performance.now()<until);
      throw Error();
    };
    const button=Array.from(reader.querySelectorAll('button')).find(b=>b.textContent==='打开对账文件夹');
    if(!button||button.disabled||!navigator.userActivation.isActive) throw Error();
    button.click();
    const report=await wait(()=>reader.querySelector('dialog.local-report[open]'),pickerTimeout);
    if(!report.textContent?.includes('已配对主评分证据 2 份，附加评审证据 0 份')||
       !report.textContent.includes('含逐项账单')) throw Error();
    const rows=[];
    for(const number of [1,2]) {
      const toggle=report.querySelector<HTMLButtonElement>('button[aria-label="试验 '+number+' 的评分证据"]')!;
      toggle.click();
      const section=await wait(()=>toggle.ariaExpanded==='true'?report.querySelector('.local-evidence'):null);
      const get=(label:string)=>Array.from(section.querySelectorAll('p')).find(p=>p.textContent?.startsWith(label))?.querySelector('code')?.textContent??'';
      const verdict=section.querySelector('strong')?.textContent;
      const passed=verdict==='主评分证据 · 通过 · 1 分';
      if(!passed && verdict!=='主评分证据 · 未通过 · 0 分') throw Error();
      rows.push({grade:get('评分 ID'),archive:get('文件 SHA-256'),output:get('回复 SHA-256'),passed});
    }
    return {sha:report.textContent.match(/清单 SHA-256 · ([0-9a-f]{64})/u)?.[1]??'',rows};
  }
  try {
    const result:Awaited<ReturnType<typeof inspect>>=await window.webContents.executeJavaScript('('+inspect.toString()+')('+(pin?60000:18000)+')',true);
    validateFolderReceipt(result,pin);
    return result;
  } catch { throw new SmokeFailure('HARNESS_MIXED_OFFLINE_FOLDER'); }
}

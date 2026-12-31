import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ackDrill, comparisonDrill, inputDrill, inspectTimeline, nativeDrill, nativeSmokeTimeout, observeModelRefusal, openHistory, receiptDrill, usesReceiptSite, SmokeSubmissions, switchTurns, waitForStopWitness } from '../src/main/smoke';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { PassThrough } from 'node:stream';
import { checkOrderRates } from '../src/main/orders-smoke';
import { checkedResults, mixedApprovals, mixedDrill, validateFolderReceipt, localPicker } from '../src/main/mixed-smoke';

test('independently scored replies require distinct receipts, original output hashes and correct named rates',()=>{
  const rows=['24','25'].map((answer,i)=>({
    answer,passed:i===1,trial:randomUUID(),attempt:randomUUID(),grade:randomUUID(),run:randomUUID(),
    name:'same · '+i,harness:i?'plugin-example':'openclaw',archive:String(i).repeat(64),
    output:createHash('sha256').update(answer).digest('hex'),
  }));
  const rates=['全部','same · 0','same · 1'].flatMap((name,i)=>['首次','最终'].map(stage=>{
    const metric=['1 / 2 · 50%','0 / 1 · 0%','1 / 1 · 100%'][i]!;
    return [name+' · '+stage,metric,metric,i?'1 / 1 · 100%':'2 / 2 · 100%'];
  }));
  const result=checkedResults(rows,rates);
  assert.deepEqual(result.map(r=>r.passed),[false,true]);
  assert.ok(result.every(r=>!('answer' in r)&&!('name' in r)));
  const [first,second]=[rows[0]!,rows[1]!];
  for(const key of ['run','trial','attempt','grade','archive','output'] as const)
    assert.throws(()=>checkedResults([first,{...second,[key]:first[key]}],rates));
  assert.throws(()=>checkedResults(rows,rates.slice(0,2)));
  assert.throws(()=>checkedResults(rows.toReversed(),rates));
  assert.throws(()=>checkedResults([first,{...second,answer:'24',output:first.output}],rates));
  assert.doesNotThrow(()=>checkedResults([{...first,answer:'25',passed:true,output:second.output},second],
    rates.map(([name,,,full])=>[name!,full!,full!,full!])));
});

test('mixed text drill verifies the required approval capability on the exact candidate',()=>{
  const plain={required_capabilities:['new_session'],capabilities:['new_session'],approval_enabled:false};
  const tool={required_capabilities:['new_session','tool_approval'],capabilities:['new_session','tool_approval'],approval_enabled:true};
  const summary='可执行 2 · 不兼容 0 · 要求审批 ';
  const row='可执行',approval='可执行 · 部署要求审批能力';
  assert.equal(mixedApprovals([plain,plain],[row,row],summary+0),0);
  assert.equal(mixedApprovals([tool,plain],[approval,row],summary+1),1);
  assert.equal(mixedApprovals([tool,tool],[approval,approval],summary+2),2);
  assert.throws(()=>mixedApprovals([tool,plain],[row,approval],summary+1));
  assert.throws(()=>mixedApprovals([tool,plain],[approval,row],summary+0));
  assert.throws(()=>mixedApprovals([tool,plain],['可执行 · 任务要求审批能力',row],summary+1));
  assert.throws(()=>mixedApprovals([{...tool,approval_enabled:false},plain],[approval,row],summary+1));
  assert.throws(()=>mixedApprovals([{...tool,capabilities:[]},plain],[approval,row],summary+1));
});

test('mixed desktop drill pins distinct native and plugin deployments and binds restart to the saved manifest',()=>{
  const native=randomUUID(),plugin=randomUUID(),id=randomUUID(),sha='a'.repeat(64);
  const pair=['octop','plugin-my-agent',plugin].join(':');
  const env={HARNIQO_SMOKE:'1',HARNIQO_SMOKE_EXPECT_PACKAGED:'1',HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:native};
  const drill=(value:string,extra={})=>mixedDrill({...env,HARNIQO_SMOKE_MIXED_DRILL:value,...extra});
  assert.equal(mixedDrill({}),undefined);
  assert.equal(drill('save:'+pair)?.nativeId,native);
  for(const phase of ['start','read']){
    assert.deepEqual(drill([phase,pair,id,sha].join(':'))?.source,{id,sha});
    for(const bad of ['',':'+id,':'+id+':wrong',':'+id+':'+sha+':more']) assert.throws(()=>drill(phase+':'+pair+bad));
  }
  for(const bad of [pair+':'+id+':'+sha,pair.replace(plugin,native),pair.replace('octop','unknown'),
    pair.replace('octop','plugin-another'),pair.replace('plugin-my-agent','hermes'),pair.replace(plugin,'bad')])
    assert.throws(()=>drill('save:'+bad));
  for(const extra of [{HARNIQO_SMOKE_EXPECT_PACKAGED:'0'},{HARNIQO_SMOKE_HARNESS_PROMPT:'custom'},
    {HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED:'1'},{HARNIQO_SMOKE_RECEIPT_DRILL:'live'}])
    assert.throws(()=>drill('save:'+pair,extra));
});

test('text handoff requires the disposable site and pins the source Run, draft and two deployments across launches',()=>{
  const native=randomUUID(),plugin=randomUUID(),id=randomUUID();
  const pair=['openclaw','plugin-langgraph',plugin].join(':');
  const sha=createHash('sha256').update(JSON.stringify([native,plugin,id,'24\n\nRecheck 17 + 8. Reply with digits only.'])).digest('hex');
  const drill=(value:string,extra={})=>mixedDrill({
    HARNIQO_SMOKE:'1',HARNIQO_SMOKE_EXPECT_PACKAGED:'1',HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:native,
    NODE_EXTRA_CA_CERTS:'test.pem',HARNIQO_SMOKE_LOGIN_ORIGIN:'http://127.0.0.1:10056',
    HARNIQO_SMOKE_API_ORIGIN:'https://127.0.0.1:10057',HARNIQO_SMOKE_LOGIN_CLIENT_ID:'company-native',
    HARNIQO_SMOKE_LOGIN_ISSUER:'https://127.0.0.1:10055/realms/company',HARNIQO_SMOKE_MIXED_DRILL:value,...extra,
  });
  assert.equal(drill('offer:'+pair)?.phase,'offer');
  const audit=['audit',pair,id,sha].join(':');
  assert.equal(drill(audit)?.phase,'audit');
  assert.throws(()=>drill(audit,{HARNIQO_SMOKE_API_ORIGIN:'https://other.invalid'}));
  assert.throws(()=>drill('audit:'+pair));
  assert.throws(()=>drill(audit.replace('plugin-langgraph','plugin-other')));
  const pin=createHash('sha256').update(JSON.stringify(['connect',native,plugin,id])).digest('hex');
  const connect=['connect',pair,id,pin].join(':');
  for (const bad of ['connect:'+pair,connect.replace(pin,sha),connect.replace(id,randomUUID()),
    connect.replace(plugin,randomUUID()),connect.replace('connect','accept'),connect.replace('langgraph','other')]) {
    assert.throws(()=>drill(bad));
  }
  assert.throws(()=>drill(connect,{HARNIQO_SMOKE_API_ORIGIN:'https://other.example'}));
  assert.deepEqual(drill(connect)?.source,{id,sha:pin});
  assert.throws(()=>drill('offer:'+pair,{HARNIQO_SMOKE_API_ORIGIN:'https://other.example'}));
  assert.throws(()=>drill('offer:'+pair+':'+id+':'+sha));
  for(const phase of ['accept','trace']) {
    const value=[phase,pair,id,sha].join(':');
    assert.deepEqual(drill(value)?.source,{id,sha});
    for(const bad of [phase+':'+pair,value.replace(id,randomUUID()),value.replace(plugin,randomUUID()),
      value.replace(sha,'0'.repeat(64)),value.replace('langgraph','different')]) assert.throws(()=>drill(bad));
    assert.throws(()=>drill(value,{HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:randomUUID()}));
  }
  const followUp='【引用的回复】\n25\n\n【本次指令】\nDouble the quoted number. Reply with digits only.';
  for(const phase of ['followup','reopen']) {
    const bound=createHash('sha256').update(JSON.stringify([phase,native,plugin,id,followUp])).digest('hex');
    const value=[phase,pair,id,bound].join(':');
    assert.deepEqual(drill(value)?.source,{id,sha:bound});
    for(const bad of [phase+':'+pair,value.replace(id,randomUUID()),value.replace(plugin,randomUUID()),
      value.replace(bound,sha),value.replace(phase,phase==='reopen'?'followup':'reopen')]) assert.throws(()=>drill(bad));
    assert.throws(()=>drill(value,{HARNIQO_SMOKE_API_ORIGIN:'https://other.example'}));
  }
});

test('installed site handoffs require a completed Run and a separate site-bound confirmation for each phase',()=>{
  const native=randomUUID(),plugin=randomUUID(),run=randomUUID();
  const login='http://test.example:10050',issuer='https://test.example:10055/realms/test';
  const client='test-desktop',api='https://test.example:10085';
  const prompt='Return the sum of 17 and 7 as digits.';
  const handoff='24\n\nAdd 1 to the number above. Reply with digits only.';
  const quote='【引用的回复】\n25\n\n【本次指令】\nDouble the quoted number. Reply with digits only.';
  const check=(value:string,extra={})=>mixedDrill({
    HARNIQO_SMOKE:'1',HARNIQO_SMOKE_EXPECT_PACKAGED:'1',HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:native,
    HARNIQO_SMOKE_LOGIN_ORIGIN:login,HARNIQO_SMOKE_LOGIN_ISSUER:issuer,HARNIQO_SMOKE_LOGIN_CLIENT_ID:client,
    HARNIQO_SMOKE_API_ORIGIN:api,HARNIQO_SMOKE_MIXED_DRILL:value,...extra,
  });
  const command=(phase:string,endpoint=api)=>{
    const sha=createHash('sha256').update(JSON.stringify(['site-handoff-v1',phase,login,issuer,client,endpoint,
      native,plugin,run,prompt,handoff,quote])).digest('hex');
    return ['site-'+phase,'openclaw','plugin-langgraph',plugin,run,sha].join(':');
  };
  for(const phase of ['offer','accept','trace','followup','reopen']) {
    const cmd=command(phase);
    assert.equal(check(cmd)?.phase,phase);
    assert.equal(check(cmd)?.source?.id,run);
    for(const bad of [cmd.replace(run,randomUUID()),cmd.replace(plugin,randomUUID()),cmd.replace('langgraph','unrelated'),
      cmd.replace('openclaw','hermes'),cmd.replace('site-',''),cmd.split(':').slice(0,4).join(':'),
      cmd.replace('site-'+phase,phase==='followup'?'site-reopen':'site-followup')]) assert.throws(()=>check(bad));
    for(const extra of [{HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:randomUUID()},{HARNIQO_SMOKE_LOGIN_CLIENT_ID:'other'},
      {HARNIQO_SMOKE_LOGIN_ISSUER:issuer+'/other'},{HARNIQO_SMOKE_LOGIN_ORIGIN:login+'0'},
      {HARNIQO_SMOKE_API_ORIGIN:'https://test.example:10084'},{HARNIQO_SMOKE_HARNESS_PROMPT:'different'},
      {HARNIQO_SMOKE_EXPECT_PACKAGED:'0'},{HARNIQO_SMOKE_MODEL_DRILL:'other'}]) assert.throws(()=>check(cmd,extra));
    for(const endpoint of ['http://test.example:10085',api+'/other','https://other.example:10085'])
      assert.throws(()=>check(command(phase,endpoint),{HARNIQO_SMOKE_API_ORIGIN:endpoint}));
  }
  for(const phase of ['start','read','connect','audit','save','other']) assert.throws(()=>check(command(phase)));
});

test('a text-only plugin stays in planned coverage without gaining an attempt, valid score or delivery',()=>{
  const text={required_capabilities:['new_session'],capabilities:['new_session'],approval_enabled:false};
  const files={...text,capabilities:['new_session','files']};
  const preflight=['可执行','文件读写能力不足'],summary='可执行 1 · 不兼容 1 · 要求审批 0';
  assert.equal(mixedApprovals([files,text],preflight,summary,true),0);
  for(const pins of [[text,files],[files,files],[text,text]]) assert.throws(()=>mixedApprovals(pins,preflight,summary,true));
  assert.throws(()=>mixedApprovals([files,text],['可执行','可执行'],summary,true));
  const answer='East=55,West=60',row={answer,passed:true,trial:randomUUID(),attempt:randomUUID(),grade:randomUUID(),
    run:randomUUID(),name:'A',harness:'openclaw',archive:'c'.repeat(64),output:createHash('sha256').update(answer).digest('hex')};
  const full='1 / 1 · 100%',half='1 / 2 · 50%',zero='0 / 1 · 0%';
  const rates=['全部','A','B'].flatMap((name,i)=>['首次','最终'].map(stage=>[name+' · '+stage,
    i===2?'无有效样本（0 / 0）':full,...Array(2).fill([half,full,zero][i])]));
  assert.equal(checkedResults([row],rates,'B').length,1);
  assert.throws(()=>checkedResults([row],rates));
  assert.throws(()=>checkedResults([row],rates,'other'));
  assert.throws(()=>checkedResults([row,{...row,run:randomUUID()}],rates,'B'));
  assert.throws(()=>checkedResults([row],rates.map(r=>r.map(cell=>cell===half?full:cell)),'B'));
  assert.throws(()=>checkedResults([row],rates.map(r=>r.map(cell=>cell.includes('无有效样本')?zero:cell)),'B'));
});

test('file experiment separates publishing, running and reading a single eligible deployment',()=>{
  const native=randomUUID(),plugin=randomUUID(),id=randomUUID(),sha='c'.repeat(64);
  const login='http://test.example:10050',api='https://test.example:10085',issuer='https://test.example:10055/id',client='desktop';
  const check=(value:string,extra={})=>mixedDrill({
    HARNIQO_SMOKE:'1',HARNIQO_SMOKE_EXPECT_PACKAGED:'1',HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:native,
    HARNIQO_SMOKE_LOGIN_ORIGIN:login,HARNIQO_SMOKE_LOGIN_ISSUER:issuer,HARNIQO_SMOKE_LOGIN_CLIENT_ID:client,
    HARNIQO_SMOKE_API_ORIGIN:api,HARNIQO_SMOKE_MIXED_DRILL:value,...extra,
  });
  for(const phase of ['save','start','read']) {
    const refs=phase==='save'?[]:[id,sha];
    const pin=createHash('sha256').update(JSON.stringify(['orders-v1',phase,login,issuer,client,api,native,plugin,...refs])).digest('hex');
    const cmd=['orders-'+phase,'openclaw','plugin-langgraph',plugin,...refs,pin].join(':');
    assert.equal(check(cmd)?.phase,phase);
    assert.equal(check(cmd)?.site,true);
    assert.deepEqual(check(cmd)?.source,phase==='save'?undefined:{id,sha});
    for(const changed of ['audit','accept','start','read','save'].filter(value=>value!==phase))
      assert.throws(()=>check(cmd.replace('orders-'+phase,'orders-'+changed)));
    for(const bad of [cmd.slice(0,-1),cmd+':',cmd.replace(plugin,randomUUID()),cmd.replace('openclaw','hermes'),
      cmd.replace('plugin-langgraph','plugin-other')]) assert.throws(()=>check(bad));
    if(refs.length) assert.throws(()=>check(cmd.replace(sha,'a'.repeat(64))));
    assert.throws(()=>check(cmd,{HARNIQO_SMOKE_API_ORIGIN:'https://test.example:10086'}));
  }
});

test('site audit pins existing experiment and manifest separately from handoff and execution',()=>{
  const native=randomUUID(),plugin=randomUUID(),id=randomUUID(),sha='d'.repeat(64);
  const login='http://test.example:10050',api='https://test.example:10085',issuer='https://test.example:10055/id',client='desktop';
  const pin=createHash('sha256').update(JSON.stringify(['site-audit-v1',login,issuer,client,api,native,plugin,id,sha])).digest('hex');
  const cmd=['site-audit','openclaw','plugin-langgraph',plugin,id,sha,pin].join(':');
  const check=(value:string,extra={})=>mixedDrill({
    HARNIQO_SMOKE:'1',HARNIQO_SMOKE_EXPECT_PACKAGED:'1',HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:native,
    HARNIQO_SMOKE_LOGIN_ORIGIN:login,HARNIQO_SMOKE_LOGIN_ISSUER:issuer,HARNIQO_SMOKE_LOGIN_CLIENT_ID:client,
    HARNIQO_SMOKE_API_ORIGIN:api,HARNIQO_SMOKE_MIXED_DRILL:value,...extra,
  });
  assert.deepEqual(check(cmd)?.source,{id,sha});
  assert.equal(check(cmd)?.phase,'audit');
  for(const bad of [cmd.slice(0,-65),cmd+':',cmd.replace(sha,'b'.repeat(64)),cmd.replace(id,randomUUID()),
    cmd.replace(plugin,randomUUID()),cmd.replace('audit','start'),cmd.replace('audit','accept'),cmd.slice(5)])
    assert.throws(()=>check(bad));
  assert.throws(()=>check(cmd,{HARNIQO_SMOKE_LOGIN_CLIENT_ID:'other'}));
  assert.throws(()=>check(cmd,{HARNIQO_SMOKE_HARNESS_PROMPT:'new run'}));
});

test('site offline folder checks both real results in order, including equal replies and outcomes',()=>{
  const sha='1'.repeat(64),output='a'.repeat(64);
  const row={grade:randomUUID(),archive:'b'.repeat(64),output,passed:true};
  const other={...row,grade:randomUUID(),archive:'c'.repeat(64)};
  for(const passed of [true,false]) {
    const rows=[row,{...other,passed}];
    const pin=createHash('sha256').update(JSON.stringify(['site-folder-v1',sha,
      rows.map(r=>[r.grade,r.archive,r.output,r.passed])])).digest('hex');
    assert.doesNotThrow(()=>validateFolderReceipt({sha,rows},pin));
    for(const wrong of [[row],[row,row],rows.toReversed(),[row,{...other,passed:!passed}],
      [row,{...other,archive:row.archive,passed}],[row,{...other,output:'d'.repeat(64),passed}]])
      assert.throws(()=>validateFolderReceipt({sha,rows:wrong},pin));
    assert.throws(()=>validateFolderReceipt({sha:'2'.repeat(64),rows},pin));
    assert.throws(()=>validateFolderReceipt({sha,rows},undefined));
  }
  assert.doesNotThrow(()=>validateFolderReceipt({sha,rows:[{...row,passed:false},other]},undefined));
});

test('offline folder receipt pin cannot enable a login, submission or unpinned macOS picker',()=>{
  const pin='f'.repeat(64);
  const check=(value:string,extra={},os:NodeJS.Platform='darwin',packaged=true)=>localPicker({
    HARNIQO_SMOKE_LOCAL_PICKER:value,HARNIQO_SMOKE:'1',HARNIQO_SMOKE_EXPECT_PACKAGED:'1',...extra},os,packaged);
  assert.deepEqual(check('folder:'+pin),{type:'folder',pin});
  for(const value of ['1','folder','folder:', 'folder:'+pin+'a', 'folder:'+pin.toUpperCase()])
    assert.throws(()=>check(value));
  for(const key of ['LOGIN_ORIGIN','HARNESS_PROMPT','MIXED_DRILL'])
    assert.throws(()=>check('folder:'+pin,{['HARNIQO_SMOKE_'+key]:'other'}));
  assert.throws(()=>check('folder:'+pin,{},'darwin',false));
  assert.deepEqual(check('folder',{},'linux'),{type:'folder'});
  assert.deepEqual(check('1',{},'linux'),{type:'file'});
});

test('only a pinned input submission can suggest a native picker directory', () => {
  const sha256 = 'a'.repeat(64);
  const env = { HARNIQO_SMOKE: '1', HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: randomUUID(),
    HARNIQO_SMOKE_HARNESS_EXPECT_REPLY: 'ok', HARNIQO_SMOKE_HARNESS_INPUT: 'orders.txt@' + sha256,
    HARNIQO_SMOKE_HARNESS_INPUT_DIRECTORY: process.cwd() };
  const send = { ...env, HARNIQO_SMOKE_HARNESS_PROMPT: 'read' };
  assert.deepEqual(inputDrill(send), { name: 'orders.txt', sha256, restore: false, pickerDirectory: process.cwd() });
  for (const invalid of [
    { ...env, HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID: randomUUID() },
    { ...send, HARNIQO_SMOKE: '0' }, { ...send, HARNIQO_SMOKE_HARNESS_INPUT: undefined },
    { ...send, HARNIQO_SMOKE_HARNESS_INPUT_DIRECTORY: '.' },
    { ...send, HARNIQO_SMOKE_HARNESS_INPUT_DIRECTORY: join(process.cwd(), 'package.json') },
  ]) assert.throws(() => inputDrill(invalid), /CONFIGURATION_INVALID/);
});

test('the packaged model drill has time for both runs before the launcher deadline', () => {
  assert.equal(nativeSmokeTimeout({}), 25_000);
  for (const harness of ['hermes', 'openclaw', 'opencode']) {
    assert.equal(nativeSmokeTimeout({ HARNIQO_SMOKE_MODEL_DRILL: harness + '-ab12ef34' }), 320_000);
  }
});

test('orders report requires both rows of every named candidate even when the totals pass', () => {
  const names = ['Hermes', 'OpenClaw', 'OpenCode'];
  const rows = ['全部', ...names].flatMap((name, i) => ['首次','最终'].map(stage =>
    [name + ' · ' + stage, ...Array(3).fill(i ? '1 / 1 · 100%' : '3 / 3 · 100%')]));
  assert.doesNotThrow(() => checkOrderRates(rows, names));
  assert.throws(() => checkOrderRates(rows.slice(0, 2), names));
  assert.throws(() => checkOrderRates(rows, names.toReversed()));
  for (const bad of ['1 / 10 · 10%', '1 / 1 · 0%', '0 / 1 · 0%']) {
    rows[5]![3] = bad;
    assert.throws(() => checkOrderRates(rows, names));
  }
});

test('installed stop drill cannot advance on a witness for a different phase or Run', async () => {
  const run = randomUUID();
  const check = async (response:string) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const waiting = waitForStopWitness('released', run, input, output);
    assert.equal(output.read().toString(), 'HARNIQO_STOP_WITNESS=released '+run+'\n');
    input.end(response+'\n');
    await waiting;
  };
  await check('released '+run);
  await assert.rejects(check('active '+run), /STOP_WITNESS/);
  await assert.rejects(check('released '+randomUUID()), /STOP_WITNESS/);
});

test('a lost acceptance can only be recovered by looking up the original command on the same session', async () => {
  const env = { HARNIQO_SMOKE: '1', HARNIQO_SMOKE_ACK_DRILL: 'submit',
    HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: randomUUID(), HARNIQO_SMOKE_HARNESS_EXIT_AFTER_ACCEPT: '1',
    HARNIQO_SMOKE_HARNESS_PROMPT: 'Return only the code ACKHE0123456789' };
  assert.equal(ackDrill({}), undefined);
  assert.throws(() => ackDrill({...env, HARNIQO_SMOKE_HARNESS_PROMPT:'other'}), /CONFIGURATION_INVALID/);
  const probe = new SmokeSubmissions(undefined, ackDrill(env));
  const session = 'https://example.test/sessions/' + randomUUID();
  const headers = { 'idempotency-key': randomUUID() };
  const receipt = { run_id: randomUUID(), command_id: randomUUID(), initial_state:'accepted' };
  const calls: string[] = [];
  const send = probe.observe(async (input, init) => {
    calls.push(String(input));
    return Response.json(receipt, {status: init?.method === 'POST' ? 202 : 200});
  });
  probe.allowTurn();
  await assert.rejects(send(session+'/runs',{method:'POST',headers}), TypeError);
  assert.throws(() => probe.confirmRecovery(receipt.run_id), /RECEIPT_MISMATCH/);
  const lookup = session+'/run-submissions:lookup';
  await assert.rejects(send(lookup,{headers:{'idempotency-key':randomUUID()}}), /RECEIPT_MISMATCH/);
  await assert.rejects(send(lookup.replace('example.test','other.test'),{headers}), /RECEIPT_MISMATCH/);
  assert.deepEqual(await (await send(lookup,{headers})).json(),receipt);
  assert.equal(probe.confirmRecovery(receipt.run_id),receipt.command_id);
  assert.equal(probe.count(),1);
  await assert.rejects(send(session+'/runs',{method:'POST',headers}), /COUNT_MISMATCH/);
  assert.deepEqual(calls,[session+'/runs',lookup]);
});

test('reopened timeline covers every event down to #1 without a gap between pages', async () => {
  const run = randomUUID();
  let first = [1,2,3,4];
  let page: number[] = [];
  const timeline = {
    querySelector: (s:string) => s === 'summary' ? {click:()=>{page=[5,6];}} : null,
    querySelectorAll: (s:string) => s.includes('button')
      ? (page[0] === 5 ? [{textContent:'较早事件',click:()=>{page=first;}}] : [])
      : page.map(seq=>({textContent:'#'+seq})),
  };
  const document = {querySelector:(s:string)=>s.includes(run) ? timeline : null};
  const window = {webContents:{executeJavaScript:(code:string) =>
    runInNewContext(code,{document,performance,setTimeout})}} as Parameters<typeof inspectTimeline>[0];
  assert.deepEqual({...await inspectTimeline(window,run)}, {pages:2,events:6});
  first = [1,2,3];
  await assert.rejects(inspectTimeline(window,run), /TIMELINE_MISMATCH/);
});

test('receipt recovery is exclusive to the isolated site and cannot carry a custom command',()=>{
  const env={HARNIQO_SMOKE_RECEIPT_DRILL:'submit',NODE_EXTRA_CA_CERTS:'fixture.pem',
    HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:randomUUID(),HARNIQO_SMOKE_LOGIN_CLIENT_ID:'company-native',
    HARNIQO_SMOKE_API_ORIGIN:'https://127.0.0.1:10057',HARNIQO_SMOKE_LOGIN_ORIGIN:'http://127.0.0.1:10056',
    HARNIQO_SMOKE_LOGIN_ISSUER:'https://127.0.0.1:10055/realms/company'};
  assert.equal(receiptDrill({}),undefined);
  const pair = [randomUUID(),randomUUID()].join(':');
  const {HARNIQO_SMOKE_RECEIPT_DRILL:phase, ...site}=env;
  const matrix = {...site,HARNIQO_SMOKE_COMPARISON_DRILL:'starter20:'+pair};
  assert.equal(usesReceiptSite(env),true);
  assert.equal(usesReceiptSite(matrix),true);
  for(const change of [{NODE_EXTRA_CA_CERTS:''},{HARNIQO_SMOKE_API_ORIGIN:'https://example.invalid'},
    {HARNIQO_SMOKE_LOGIN_ISSUER:'https://example.invalid'},{HARNIQO_SMOKE_LOGIN_CLIENT_ID:'other'},
    {HARNIQO_SMOKE_LOGIN_ORIGIN:'http://example.invalid'},{HARNIQO_SMOKE_COMPARISON_DRILL:'orders-submit:'+pair}])
    assert.equal(usesReceiptSite({...matrix,...change}),false);
  assert.throws(()=>usesReceiptSite({...matrix,...env}),/HARNESS_SMOKE_CONFIGURATION_INVALID/);
  for(const phase of ['submit','recover','live','version','dataset']) assert.equal(receiptDrill({...env,HARNIQO_SMOKE_RECEIPT_DRILL:phase}),phase);
  for(const change of [{HARNIQO_SMOKE_HARNESS_PROMPT:'other'},{HARNIQO_SMOKE_STOP_DRILL:'opencode-12345678'},
    {HARNIQO_SMOKE_RECEIPT_DRILL:'retry'},{NODE_EXTRA_CA_CERTS:''},{HARNIQO_SMOKE_API_ORIGIN:'https://example.invalid'}])
    assert.throws(()=>receiptDrill({...env,...change}),/HARNESS_SMOKE_CONFIGURATION_INVALID/);
});

test('history waits for the single deployment to finish switching and still fails on a read error', async () => {
  const deployment = randomUUID();
  const select = { value: '', disabled: true };
  let status = 'loading';
  const document = { querySelector(selector: string) {
    if (selector === '#harness-deployment') return select;
    return selector === '[data-history-state="' + status + '"]' ? {} : null;
  } };
  const window = { webContents: { executeJavaScript: (code: string) =>
    runInNewContext(code, { document, performance, setTimeout }) } } as Parameters<typeof openHistory>[0];
  const reading = openHistory(window, deployment);
  select.value = deployment;
  select.disabled = false;
  status = 'loaded';
  await reading;
  status = 'error';
  await assert.rejects(openHistory(window, deployment), /HARNESS_HISTORY_SMOKE_FAILED/);
});

test('switches require distinct available deployments and complete turns before the first submission', () => {
  const first = randomUUID();
  const second = { deploymentId: randomUUID(), prompt: 'a', expected: 'A' };
  const third = { deploymentId: randomUUID(), prompt: 'b', expected: 'B' };
  const available = [first, second.deploymentId, third.deploymentId];
  const check = (list:unknown[]) => switchTurns(JSON.stringify(list), first, available);
  assert.deepEqual(check([second, third]), [second, third]);
  for (const invalid of [[], [second, second], [second, null], [second, {...third, prompt: ' '}],
    [{...second, deploymentId: first}], [second, {...third, deploymentId: randomUUID()}], [{...second, expected: ''}]]) {
    assert.throws(() => check(invalid), /HARNESS_SMOKE_CONFIGURATION_INVALID/);
  }
});

const session = 'https://platform.invalid/v1/organizations/o/projects/p/sessions/s';
const runs = session + '/runs';

test('only an exact input restore may request a native artifact save', () => {
  const sha = 'b'.repeat(64);
  const env = { HARNIQO_SMOKE_HARNESS_INPUT: 'orders.txt@' + 'a'.repeat(64),
    HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: randomUUID(), HARNIQO_SMOKE_HARNESS_EXPECT_REPLY: 'ok',
    HARNIQO_SMOKE_HARNESS_SAVE_OUTPUT: 'totals.txt@' + sha };
  const restore = { ...env, HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID: randomUUID() };
  assert.deepEqual(inputDrill(restore), { name: 'orders.txt', sha256: 'a'.repeat(64), restore: true,
    output: { name: 'totals.txt', sha256: sha } });
  for (const plan of [{...env, HARNIQO_SMOKE_HARNESS_PROMPT: 'write'},
    {...restore,HARNIQO_SMOKE_HARNESS_INPUT:undefined},
    {...restore,HARNIQO_SMOKE_HARNESS_SAVE_OUTPUT:'../totals.txt@' + sha},
    {...restore,HARNIQO_SMOKE_HARNESS_SAVE_OUTPUT:'totals.txt@bad'}]) {
    assert.throws(() => inputDrill(plan), /CONFIGURATION_INVALID/);
  }
});

test('installed file probe binds the upload to a pinned text fixture and never resubmits on restore', async () => {
  const sha256 = 'a'.repeat(64);
  const env = { HARNIQO_SMOKE_HARNESS_INPUT: 'orders.txt@' + sha256,
    HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: randomUUID(), HARNIQO_SMOKE_HARNESS_EXPECT_REPLY: 'ok' };
  const sending = { ...env, HARNIQO_SMOKE_HARNESS_PROMPT: 'read' };
  const restore = { ...env, HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID: randomUUID() };
  assert.equal(inputDrill({}), undefined);
  for (const invalid of [env, {...sending,...restore}, {...sending,HARNIQO_SMOKE_HARNESS_SWITCH:'[]'},
    {...sending,HARNIQO_SMOKE_HARNESS_INPUT:'../orders.txt@'+sha256}, {...sending,HARNIQO_SMOKE_HARNESS_INPUT:'orders.txt@a'}]) {
    assert.throws(() => inputDrill(invalid), /CONFIGURATION_INVALID/);
  }
  const uploaded = {purpose:'input',filename:'orders.txt',sha256};
  let forwarded = 0;
  const transport = async () => { forwarded++; return new Response(); };
  for (const [plan,metadata] of [[restore,uploaded],[sending,{...uploaded,sha256:'b'.repeat(64)}],
    [sending,{...uploaded,filename:'other.txt'}]] as const) {
    const send = new SmokeSubmissions(inputDrill(plan)).observe(transport);
    await assert.rejects(send(session+'/uploads',{method:'POST',body:JSON.stringify(metadata)}), /INPUT_MISMATCH/);
  }
  assert.equal(forwarded,0);
  const probe = new SmokeSubmissions(inputDrill(sending));
  const send = probe.observe(transport);
  probe.allowTurn();
  await assert.rejects(send(runs,{method:'POST'}), /INPUT_MISMATCH/);
  const valid = new SmokeSubmissions(inputDrill(sending));
  valid.allowTurn();
  const submit = valid.observe(transport);
  await submit(session+'/uploads',{method:'POST',body:JSON.stringify(uploaded)});
  await submit(runs,{method:'POST'});
  assert.equal(valid.count(),1);
  assert.equal(forwarded,2);
});

test('Hermes drill is opt-in, constrained to synthetic prompts and a named deployment', () => {
  const env = { HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: randomUUID() };
  const drill = (action: string, other = {}) =>
    nativeDrill({...env, HARNIQO_SMOKE_HERMES_DRILL: action + '-ae123456', ...other});
  assert.equal(nativeDrill(env), undefined);
  assert.equal(drill('cancel')?.harness, 'hermes');
  assert.equal(drill('cancel')?.followup, 'APPROVAL-hermes-again-ae123456');
  for (const action of ['deny','allow','revoke']) {
    assert.equal(drill(action)?.followup, undefined);
    assert.equal(drill(action)?.expected, 'done-APPROVAL-hermes-' + action + '-ae123456');
  }
  for (const key of ['DEPLOYMENT_ID','PROMPT','SWITCH','RESTORE_RUN_ID','EXIT_AFTER_ACCEPT','FOLLOWUP_PROMPT']) {
    assert.throws(() => drill('cancel', {['HARNIQO_SMOKE_HARNESS_' + key]:'x'}), /CONFIGURATION_INVALID/);
  }
  assert.throws(() => drill('other'), /CONFIGURATION_INVALID/);
});

test('only a one-time allow requires a download for each native file drill', () => {
  const env = {HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:randomUUID()};
  for (const h of ['hermes','openclaw','opencode']) {
    const drill = (action:string) => nativeDrill(h === 'hermes'
      ? {...env,HARNIQO_SMOKE_HERMES_DRILL:action+'-fa123456'}
      : {...env,HARNIQO_SMOKE_APPROVAL_DRILL:h+'-'+action+'-fa123456'});
    const content = Buffer.from('output-APPROVAL-'+h+'-allow-fa123456\n');
    assert.deepEqual(drill('allow')?.output, {name:'result.txt',size:content.length,
      mediaType:h === 'hermes' ? 'text/plain' : 'application/octet-stream',
      sha256:createHash('sha256').update(content).digest('hex')});
    assert.equal(drill('deny')?.output,undefined);
    assert.equal(drill('revoke')?.output,undefined);
    if (h === 'hermes') assert.throws(()=>drill('expire'),/CONFIGURATION_INVALID/);
    else assert.equal(drill('expire')?.output,undefined);
  }
});

test('model checks pin two distinct turns to a single native deployment without approval or file actions', () => {
  const target = {HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:randomUUID()};
  for (const h of ['hermes','openclaw','opencode']) {
    const env = {...target,HARNIQO_SMOKE_MODEL_DRILL:h+'-ab12ef34'};
    const drill = nativeDrill(env);
    assert.equal(drill?.action,'model');
    assert.equal(drill?.harness,h);
    assert.equal(drill?.prompt,'MODEL-'+h+'-match-ab12ef34');
    assert.equal(drill?.expected,'confirmed-'+h+'-ab12ef34');
    assert.equal(drill?.followup,'MODEL-'+h+'-mismatch-ab12ef34');
    assert.equal(drill?.followupExpected,'withheld-'+h+'-ab12ef34');
    assert.equal(drill?.output,undefined);
    for (const extra of [{HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:undefined},
      {HARNIQO_SMOKE_HARNESS_EXPECT_REPLY:'substitution'},{HARNIQO_SMOKE_HARNESS_SWITCH:'other'},
      {HARNIQO_SMOKE_HERMES_DRILL:'deny-ab12ef34'},{HARNIQO_SMOKE_STOP_WITNESS:'1'},
      {HARNIQO_SMOKE_APPROVAL_DRILL:'openclaw-allow-ab12ef34'},{HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED:'1'}]) {
      assert.throws(()=>nativeDrill({...env,...extra}),/CONFIGURATION_INVALID/);
    }
  }
  for (const value of ['', 'octop-ab12ef34','opencode-typo','hermes-ab12ef34-extra']) {
    assert.throws(()=>nativeDrill({...target,HARNIQO_SMOKE_MODEL_DRILL:value}),/CONFIGURATION_INVALID/);
  }
});

test('a model refusal needs the matching visible diagnosis with no transient or final answer', async () => {
  for (const scenario of ['refusal','transient','reply','success','hidden','other failure','old task','other prompt']) {
    let submitted=0,closed=false;
    const section={
      dataset:{runId:'next',runState:scenario==='success'?'succeeded':'failed',runReadState:'loaded'},
      querySelector:(selector:string)=>{
        if (selector==='.workbench-reply') return scenario==='reply'?{}:null;
        if (selector==='.workbench-turn p') return {textContent:scenario==='other prompt'?'other':'change'};
        return {checkVisibility:()=>scenario!=='hidden',textContent:scenario==='other failure'?'执行失败':'模型、提供方与部署配置不符，已拦截回复'};
      },
    };
    let clock=0;
    const result=await runInNewContext('('+observeModelRefusal.toString()+')(form,known,"change","withheld")',{
      form:{requestSubmit:()=>{submitted++;}},known:new Set(scenario==='old task'?['next']:[]),
      document:{body:{textContent:''},querySelector:()=>section},
      performance:{now:()=>clock+=70000},setTimeout:(resolve:()=>void)=>resolve(),
      MutationObserver:class {
        observe(){}
        takeRecords(){return scenario==='transient'?[{oldValue:'withheld',addedNodes:[]}]:[];}
        disconnect(){closed=true;}
      },
    });
    assert.equal(result.status==='model_refused',scenario==='refusal',scenario);
    assert.equal(submitted,1);
    assert.ok(closed);
  }
});

test('missing approval checks isolate a task selection from a mandatory project policy', () => {
  const target = {HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:randomUUID()};
  for (const scope of ['task','project']) {
    const tag = 'require-'+scope+'-ab12ef34';
    const env = {...target,HARNIQO_SMOKE_HERMES_DRILL:tag};
    const test = nativeDrill(env);
    assert.equal(test?.action,'require-'+scope);
    assert.equal(test?.prompt,'APPROVAL-hermes-'+tag);
    assert.equal(test?.output,undefined);
    assert.equal(test?.followup,undefined);
    for (const extra of [{HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:undefined},
      {HARNIQO_SMOKE_HARNESS_PROMPT:'prompt'},{HARNIQO_SMOKE_STOP_WITNESS:'1'},
      {HARNIQO_SMOKE_APPROVAL_DRILL:'opencode-allow-ab12ef34'}]) {
      assert.throws(()=>nativeDrill({...env,...extra}),/CONFIGURATION_INVALID/);
    }
    assert.throws(()=>nativeDrill({...target,HARNIQO_SMOKE_APPROVAL_DRILL:'opencode-'+tag}),/CONFIGURATION_INVALID/);
  }
});

test('installed approval drills require one dedicated deployment and an isolated file case', () => {
  const drill=(value:string,extra={})=>nativeDrill({HARNIQO_SMOKE_APPROVAL_DRILL:value,
    HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:randomUUID(),...extra});
  for (const harness of ['openclaw','opencode']) for (const action of ['allow','deny','expire','revoke']) {
    const value=harness+'-'+action+'-ac123456';
    assert.equal(drill(value)?.harness,harness);
    assert.equal(drill(value)?.action,action);
    assert.equal(drill(value)?.prompt,'APPROVAL-'+value);
    assert.equal(drill(value)?.followup,undefined);
    for (const extra of [{HARNIQO_SMOKE_HERMES_DRILL:'allow-ac123456'},{HARNIQO_SMOKE_STOP_DRILL:'openclaw-ac123456'},
      {HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:''},{HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED:'1'},
      {HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID:randomUUID()},{HARNIQO_SMOKE_HARNESS_PROMPT:'other'}]) {
      assert.throws(()=>drill(value,extra),/CONFIGURATION_INVALID/);
    }
  }
  for(const invalid of ['', 'octop-allow-ac123456','openclaw-cancel-ac123456','opencode-expire-ac123456-extra',
    'openclaw-allow','opencode-allow-xxxxxxxx']) {
    assert.throws(()=>drill(invalid),/CONFIGURATION_INVALID/);
  }
});

test('stop drills name the exact runtime and cannot mix with approval or ordinary submissions', () => {
  const env = { HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: randomUUID() };
  const guarded = {...env, HARNIQO_SMOKE_STOP_WITNESS:'1'};
  assert.throws(()=>nativeDrill(guarded), /CONFIGURATION_INVALID/);
  assert.throws(()=>nativeDrill({...guarded,HARNIQO_SMOKE_HERMES_DRILL:'allow-aabbccdd'}), /CONFIGURATION_INVALID/);
  assert.ok(nativeDrill({...guarded,HARNIQO_SMOKE_HERMES_DRILL:'cancel-aabbccdd'})?.witness);
  const drill = (tag:string,extra={}) => nativeDrill({...env,HARNIQO_SMOKE_STOP_DRILL:tag,...extra});
  for (const harness of ['opencode','openclaw']) {
    const tag = harness + '-aabbccdd';
    const result = drill(tag);
    assert.equal(result?.action,'cancel');
    assert.equal(result?.harness,harness);
    assert.equal(result?.prompt,'APPROVAL-' + harness + '-cancel-aabbccdd');
    assert.equal(result?.followupExpected,'done-APPROVAL-' + harness + '-again-aabbccdd');
    for (const extra of [{HARNIQO_SMOKE_HERMES_DRILL:'allow-aabbccdd'}, {HARNIQO_SMOKE_HARNESS_PROMPT:'other'},
      {HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:''}, {HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED:'1'}])
      assert.throws(()=>drill(tag,extra),/CONFIGURATION_INVALID/);
  }
  for (const tag of ['','opencode','other-aabbccdd','openclaw-allow-aabbccdd','hermes-aabbccdd'])
    assert.throws(()=>drill(tag),/CONFIGURATION_INVALID/);
});

test('an Octop handoff requires a distinct target and a single pinned upload on the refused turn',async()=>{
  const source=randomUUID(), target=randomUUID();
  const drill=(to:string)=>nativeDrill({HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:source,
    HARNIQO_SMOKE_STOP_DRILL:'octop-aabbccdd-to-'+to});
  for (const invalid of [source,'',target+'-other']) assert.throws(()=>drill(invalid),/CONFIGURATION_INVALID/);
  assert.equal(drill(target)?.handoff,target);
  assert.equal(drill(target)?.harness,'octop');
  const input={name:'orders.txt',sha256:'c'.repeat(64)};
  const guard=new SmokeSubmissions();
  const send=guard.observe(async()=>new Response(null,{status:202}));
  assert.throws(()=>guard.requireUpload(input),/INPUT_MISMATCH/);
  guard.allowTurn();
  await send(runs,{method:'POST'});
  guard.requireUpload(input);
  assert.throws(()=>guard.requireUpload(input),/INPUT_MISMATCH/);
  guard.allowTurn();
  await assert.rejects(send(runs,{method:'POST'}),/INPUT_MISMATCH/);
  const upload={method:'POST',body:JSON.stringify({purpose:'input',filename:input.name,sha256:input.sha256})};
  await send(session+'/uploads',upload);
  await send(runs,{method:'POST'});
  guard.allowTurn();
  await send(runs,{method:'POST'});
  assert.equal(guard.count(),3);
  await assert.rejects(send(session+'/uploads',upload),/INPUT_MISMATCH/);
});

function fixture() {
  const guard = new SmokeSubmissions();
  let sent = 0;
  const send = guard.observe(async () => {
    sent++;
    return new Response(null, {status:202});
  });
  return {guard,send,sent:()=>sent};
}

test('real request count excludes history reads and receipts, requires one start per turn', async () => {
  const {guard,send,sent} = fixture();
  await send(new URL(runs+'?limit=25'));
  await send(session+'/run-submissions:lookup');
  assert.equal(guard.count(),0);
  guard.allowTurn();
  assert.throws(()=>guard.count(),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
  await send(new URL(runs),{method:'POST'});
  guard.allowTurn();
  await send(new Request(runs,{method:'POST'}));
  assert.equal(guard.count(),2);
  assert.equal(sent(),4);
  await assert.rejects(send(runs,{method:'POST'}),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
  assert.throws(()=>guard.count(),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
  assert.equal(sent(),4);
});

test('no submission or rerun reaches the network on reopen even if renderer catches the rejection', async () => {
  for (const route of [runs+'/?retry=1', 'https://platform.invalid/v1/organizations/o/projects/p/runs/r/rerun']) {
    const {guard,send,sent} = fixture();
    await assert.rejects(send(route,{method:'post'}),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
    assert.equal(sent(),0);
    assert.throws(()=>guard.count(),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
  }
});

test('installed compact comparison separates saving, starting and reopening one site-bound snapshot', () => {
  const targets = { hermes: randomUUID(), openclaw: randomUUID(), opencode: randomUUID() };
  const source = { id: randomUUID(), sha256: 'd'.repeat(64) };
  const site = { HARNIQO_SMOKE_LOGIN_ORIGIN: 'http://lab.test:10050',
    HARNIQO_SMOKE_LOGIN_ISSUER: 'https://lab.test:10055/realms/example',
    HARNIQO_SMOKE_LOGIN_CLIENT_ID: 'desktop', HARNIQO_SMOKE_API_ORIGIN: 'https://lab.test:10085' };
  const parse = (value:string, changes={}) => comparisonDrill({ ...site, HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:targets.hermes,
    HARNIQO_SMOKE_COMPARISON_DRILL:value,...changes });
  const drill = (tag:string, ref:string[], origin=site.HARNIQO_SMOKE_API_ORIGIN) => {
    const pin = ['compact-v1',tag,...Object.values(site).slice(0,3),origin,...Object.values(targets),...ref];
    return [tag,targets.openclaw,targets.opencode,...ref,createHash('sha256').update(JSON.stringify(pin)).digest('hex')].join(':');
  };
  for (const tag of ['code-save','code-start','code-read']) {
    const ref=tag==='code-save'?[]:Object.values(source);
    const value=drill(tag,ref);
    assert.deepEqual(parse(value),{tag,targets,...(ref.length && {source})});
    for(const changed of [value+':x',value.slice(0,-1),value.replace(targets.opencode,randomUUID()),
      drill(tag,ref.length?[]:Object.values(source)),value.replace(tag,tag==='code-read'?'code-start':'code-read')])
      assert.throws(()=>parse(changed),/CONFIGURATION_INVALID/);
    if(ref.length) assert.throws(()=>parse(value.replace(source.id,randomUUID())),/CONFIGURATION_INVALID/);
    for(const api of ['https://another.test','http://lab.test:10085'])
      assert.throws(()=>parse(drill(tag,ref,api),{HARNIQO_SMOKE_API_ORIGIN:api}),/CONFIGURATION_INVALID/);
    assert.throws(()=>parse(value,{HARNIQO_SMOKE_LOGIN_CLIENT_ID:'different'}),/CONFIGURATION_INVALID/);
  }
});

test('installed fixed rerun, comparison and native saves require an exact source receipt', () => {
  const targets = { hermes: randomUUID(), openclaw: randomUUID(), opencode: randomUUID() };
  const source = { id: randomUUID(), sha256: 'c'.repeat(64) };
  const parse = (tag: string, suffix: string) => comparisonDrill({
    HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: targets.hermes,
    HARNIQO_SMOKE_COMPARISON_DRILL: [tag, targets.openclaw, targets.opencode].join(':') + suffix,
  });
  const parent = ':' + source.id + ':' + source.sha256;
  for (const tag of ['orders-rerun', 'orders-pair', 'orders-export', 'orders-withdraw', 'orders-reassign']) {
    assert.deepEqual(parse(tag, parent), { tag, targets, source });
    for (const suffix of ['', ':' + source.id, ':bad:' + source.sha256, parent.slice(0, -1), parent + ':retry']) {
      assert.throws(() => parse(tag, suffix), /CONFIGURATION_INVALID/);
    }
  }
  for (const tag of ['orders-submit', 'orders-read', 'starter20']) {
    assert.throws(() => parse(tag, parent), /CONFIGURATION_INVALID/);
  }
});

test('comparison drill pins exactly three distinct deployments and excludes other writes', () => {
  const targets = { hermes: randomUUID(), openclaw: randomUUID(), opencode: randomUUID() };
  const value = 'abcd0123:' + targets.openclaw + ':' + targets.opencode;
  const env = { HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: targets.hermes, HARNIQO_SMOKE_COMPARISON_DRILL: value };
  assert.equal(comparisonDrill({}), undefined);
  assert.deepEqual(comparisonDrill(env), { tag: 'abcd0123', targets });
  const matrix = value.replace('abcd0123', 'starter20');
  assert.deepEqual(comparisonDrill({ ...env, HARNIQO_SMOKE_COMPARISON_DRILL: matrix }), { tag: 'starter20', targets });
  for (const tag of ['orders-submit', 'orders-read']) {
    const drill = value.replace('abcd0123', tag);
    assert.deepEqual(comparisonDrill({ ...env, HARNIQO_SMOKE_COMPARISON_DRILL: drill }), { tag, targets });
    assert.throws(() => comparisonDrill({ ...env, HARNIQO_SMOKE_COMPARISON_DRILL: drill + ':retry' }));
  }
  for (const invalid of ['', matrix + ':', value + ':', value.slice(1), value.replace(targets.opencode, targets.hermes),
    value.replace(targets.openclaw, 'unknown')]) {
    assert.throws(() => comparisonDrill({ ...env, HARNIQO_SMOKE_COMPARISON_DRILL: invalid }));
  }
  for (const key of ['HARNESS_PROMPT', 'APPROVAL_DRILL', 'WORKBENCH_EXPECT_DENIED', 'HARNESS_RESTORE_RUN_ID']) {
    assert.throws(() => comparisonDrill({ ...env, ['HARNIQO_SMOKE_' + key]: '1' }));
  }
});

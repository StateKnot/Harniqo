import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { BrowserWindow, Session } from 'electron';
import { HARNESS_RUN_STATES, type MainRuntimeInfo, type RuntimeInfo } from '../shared/interface';
import { APP_URL, SmokeFailure } from './policy';
import { inspectMatrix } from './matrix-smoke';
import { inspectOrders } from './orders-smoke';
import { inspectComparison } from './comparison-smoke';
import { inspectAuditFolder, inspectMixed, mixedDrill, localPicker, localSite, siteBinding } from './mixed-smoke';

let smokeSession: Session | undefined;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

export function comparisonDrill(env: NodeJS.ProcessEnv) {
  const value = env.HARNIQO_SMOKE_COMPARISON_DRILL;
  if (value === undefined) return;
  const [tag, openclaw, opencode, ...ref] = value.split(':');
  const code = tag === 'code-save' || tag === 'code-start' || tag === 'code-read';
  const confirmation = code ? ref.pop() : undefined;
  const linked = tag === 'code-start' || tag === 'code-read' || tag === 'orders-rerun' || tag === 'orders-pair' || tag === 'orders-export' || tag === 'orders-withdraw' || tag === 'orders-reassign';
  const source = linked && ref.length === 2 && uuid.test(ref[0]!) && /^[0-9a-f]{64}$/u.test(ref[1]!)
    ? { id: ref[0]!, sha256: ref[1]! } : undefined;
  const hermes = env.HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID;
  if (!tag || (linked ? !source : ref.length !== 0 || !code && !/^(?:[a-f0-9]{8}|starter20|orders-submit|orders-read)$/u.test(tag))
    || !hermes || !openclaw || !opencode
    || ![hermes, openclaw, opencode].every(id => uuid.test(id)) || new Set([hermes, openclaw, opencode]).size !== 3
    || env.HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED !== undefined
    || Object.keys(env).some(k => (k.startsWith('HARNIQO_SMOKE_HARNESS_') && k !== 'HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID')
      || (k.startsWith('HARNIQO_SMOKE_') && k.endsWith('_DRILL') && k !== 'HARNIQO_SMOKE_COMPARISON_DRILL'))) {
    throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  if (code) {
    const site = siteBinding(env);
    const pin = ['compact-v1',tag,...(site ?? []),hermes,openclaw,opencode,...ref];
    if (!site || createHash('sha256').update(JSON.stringify(pin)).digest('hex') !== confirmation)
      throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  return { tag, targets: { hermes, openclaw, opencode }, ...(source && { source }) };
}

type TextFixture = { name: string; sha256: string };
type InputFixture = TextFixture & { restore: boolean; output?: TextFixture; pickerDirectory?: string };
const pinnedText = /^([a-zA-Z0-9_-]{1,80}\.txt)@([a-f0-9]{64})$/u;

export function inputDrill(env: NodeJS.ProcessEnv): InputFixture | undefined {
  const value = env['HARNIQO_SMOKE_HARNESS_INPUT'];
  const save = env['HARNIQO_SMOKE_HARNESS_SAVE_OUTPUT'];
  const pickerDirectory = env['HARNIQO_SMOKE_HARNESS_INPUT_DIRECTORY'];
  if (value === undefined && save === undefined && pickerDirectory === undefined) return;
  const match = pinnedText.exec(value ?? '');
  const output = pinnedText.exec(save ?? '');
  const restore = env['HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID'];
  const keys = ['INPUT','DEPLOYMENT_ID','EXPECT_REPLY',restore === undefined ? 'PROMPT' : 'RESTORE_RUN_ID'];
  if (pickerDirectory !== undefined) {
    if (env.HARNIQO_SMOKE !== '1' || restore !== undefined || !isAbsolute(pickerDirectory))
      throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
    try {
      if (lstatSync(pickerDirectory).isDirectory()) keys.push('INPUT_DIRECTORY');
    } catch { throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID'); }
  }
  if (restore !== undefined && output) keys.push('SAVE_OUTPUT');
  if (!match || (save !== undefined && !output) || !uuid.test(env['HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID'] ?? '')
    || !env['HARNIQO_SMOKE_HARNESS_EXPECT_REPLY'] || env['HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED']
    || (restore === undefined ? !env['HARNIQO_SMOKE_HARNESS_PROMPT']?.trim() : !uuid.test(restore))
    || Object.keys(env).some(key => key.startsWith('HARNIQO_SMOKE_HARNESS_')
      && !keys.includes(key.slice('HARNIQO_SMOKE_HARNESS_'.length)))) {
    throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  return { name: match[1]!, sha256: match[2]!, restore: restore !== undefined,
    ...(pickerDirectory && { pickerDirectory }),
    ...(output && { output: { name: output[1]!, sha256: output[2]! } }) };
}

export function ackDrill(env: NodeJS.ProcessEnv) {
  const phase = env.HARNIQO_SMOKE_ACK_DRILL;
  if (phase === undefined) return;
  const allowed = phase === 'submit' ? ['EXIT_AFTER_ACCEPT','PROMPT'] : ['RESTORE_RUN_ID','EXPECT_REPLY'];
  if (env.HARNIQO_SMOKE !== '1' || !uuid.test(env.HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID ?? '')
    || (phase !== 'submit' && phase !== 'read')
    || (phase === 'submit' ? env.HARNIQO_SMOKE_HARNESS_EXIT_AFTER_ACCEPT !== '1'
        || !/^Return only the code ACK(?:HE|CL|CO)[a-f0-9]{10}$/u.test(env.HARNIQO_SMOKE_HARNESS_PROMPT ?? '')
      : !uuid.test(env.HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID ?? '')
        || !/^ACK(?:HE|CL|CO)[a-f0-9]{10}$/u.test(env.HARNIQO_SMOKE_HARNESS_EXPECT_REPLY ?? ''))
    || env.HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED !== undefined
    || Object.keys(env).some(k => k.startsWith('HARNIQO_SMOKE_') &&
      (k.endsWith('_DRILL') && k !== 'HARNIQO_SMOKE_ACK_DRILL'
        || k.startsWith('HARNIQO_SMOKE_HARNESS_') && !['DEPLOYMENT_ID',...allowed].includes(k.slice('HARNIQO_SMOKE_HARNESS_'.length))))) {
    throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  return phase;
}

// Only the isolated smoke process uses this transport. Allow one start per
// explicit turn, and no replay or rerun while reopening history.
export class SmokeSubmissions {
  private fixture: InputFixture | undefined;
  private inputPrepared = false;
  constructor(fixture?: InputFixture, private readonly ack?: 'submit' | 'read') { this.fixture = fixture; }
  private lost?: { lookup: string; key: string; run: string; command: string; recovered: boolean };

  confirmRecovery(runId: string) {
    this.count();
    if (!this.lost?.recovered || this.lost.run !== runId) throw new SmokeFailure('HARNESS_RECEIPT_MISMATCH');
    return this.lost.command;
  }
  private allowed = 0;
  private attempts = 0;
  private blocked = false;

  requireUpload(fixture: TextFixture) {
    this.count();
    if (this.fixture || this.attempts !== 1) throw new SmokeFailure('HARNESS_INPUT_MISMATCH');
    this.fixture = { ...fixture, restore: false };
  }

  allowTurn() {
    this.count();
    this.allowed++;
  }

  count() {
    if (this.blocked || this.attempts !== this.allowed) throw new SmokeFailure('HARNESS_SUBMISSION_COUNT_MISMATCH');
    return this.attempts;
  }

  observe(transport: typeof fetch): typeof fetch {
    return async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        const route = new URL(request?.url ?? String(input)).pathname.replace(/\/+$/u, '');
        if (this.fixture && route.endsWith('/uploads')) {
          const file = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
          if (this.fixture.restore || this.inputPrepared || file?.purpose !== 'input'
            || file.filename !== this.fixture.name || file.sha256 !== this.fixture.sha256) {
            this.blocked = true;
            throw new SmokeFailure('HARNESS_INPUT_MISMATCH');
          }
          this.inputPrepared = true;
        }
        const rerun = route.endsWith('/rerun');
        if (rerun || route.endsWith('/runs')) {
          if (this.fixture && !this.inputPrepared) throw new SmokeFailure('HARNESS_INPUT_MISMATCH');
          this.attempts++;
          if (rerun || this.attempts > this.allowed) this.blocked = true;
          this.count();
        }
      }
      if (this.ack === 'submit') {
        const url = request?.url ?? String(input);
        const start = method === 'POST' && /\/sessions\/[^/]+\/runs$/u.test(url);
        if (start || url.endsWith('/run-submissions:lookup')) {
          const key = new Headers(init?.headers ?? request?.headers).get('idempotency-key');
          const lost = this.lost;
          if (!key || !uuid.test(key) || (!start && (method !== 'GET' || !lost || lost.recovered
            || key !== lost.key || url !== lost.lookup))) throw new SmokeFailure('HARNESS_RECEIPT_MISMATCH');
          const response = await transport(input, init);
          if (response.status !== (start ? 202 : 200)) throw new SmokeFailure('HARNESS_RECEIPT_MISMATCH');
          const receipt = await (start ? response : response.clone()).json();
          if (receipt.initial_state !== 'accepted' || !uuid.test(receipt.run_id) || !uuid.test(receipt.command_id)) {
            throw new SmokeFailure('HARNESS_RECEIPT_MISMATCH');
          }
          if (start) {
            this.lost = {lookup:url.slice(0,-4)+'run-submissions:lookup', key, run:receipt.run_id, command:receipt.command_id, recovered:false};
            // A real 202 was received. Withhold it only from the workbench under test.
            throw new TypeError('Simulated lost acknowledgement');
          }
          if (!lost || receipt.run_id !== lost.run || receipt.command_id !== lost.command) throw new SmokeFailure('HARNESS_RECEIPT_MISMATCH');
          lost.recovered = true;
          return response;
        }
      }
      return transport(input, init);
    };
  }
}

const submissions = new SmokeSubmissions(process.env['HARNIQO_SMOKE'] === '1' ? inputDrill(process.env) : undefined,
  process.env.HARNIQO_SMOKE === '1' ? ackDrill(process.env) : undefined);
export function bindSmokeSession(active: Session, transport: typeof fetch) {
  smokeSession = active;
  // The isolated receipt site uses the same temporary CA as the browser login.
  // Only this loopback drill uses Node's verified TLS transport for the API.
  if (usesReceiptSite(process.env)) return submissions.observe((url, init) => {
    const origin = new URL(url instanceof Request ? url.url : String(url)).origin;
    if (origin !== 'https://127.0.0.1:10057') throw new SmokeFailure('RECEIPT_ORIGIN_MISMATCH');
    return fetch(url, {...init, redirect:'error'});
  });
  return submissions.observe(transport);
}

export function usesReceiptSite(env: NodeJS.ProcessEnv) {
  return !!receiptDrill(env) || (localSite(env) && (comparisonDrill(env)?.tag === 'starter20' || !!mixedDrill(env)));
}

export function receiptDrill(env: NodeJS.ProcessEnv) {
  const phase = env.HARNIQO_SMOKE_RECEIPT_DRILL;
  if (phase === undefined) return;
  if (!['submit','recover','live','version','dataset'].includes(phase) || !localSite(env) ||
    !uuid.test(env.HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID ?? '') ||
    Object.keys(env).some(k=>k.startsWith('HARNIQO_SMOKE_') &&
      (k.endsWith('_DRILL') && k!=='HARNIQO_SMOKE_RECEIPT_DRILL' ||
       k.startsWith('HARNIQO_SMOKE_HARNESS_') && k!=='HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID' ||
       k==='HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED'))) throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  return phase;
}

export function nativeSmokeTimeout(env: NodeJS.ProcessEnv) {
  return env.HARNIQO_SMOKE_COMPARISON_DRILL ? 550_000
    : env.HARNIQO_SMOKE_MIXED_DRILL || env.HARNIQO_SMOKE_LOCAL_PICKER?.startsWith('folder:') ? 100_000
    : env['HARNIQO_SMOKE_HERMES_DRILL']?.startsWith('cancel-') ? 550_000
    : env['HARNIQO_SMOKE_HARNESS_INPUT'] ? 310_000
    : env['HARNIQO_SMOKE_HERMES_DRILL'] || env['HARNIQO_SMOKE_STOP_DRILL']
      || env['HARNIQO_SMOKE_APPROVAL_DRILL'] || env.HARNIQO_SMOKE_MODEL_DRILL ? 320_000
    : env['HARNIQO_SMOKE_HARNESS_SWITCH'] ? 390_000
    : env['HARNIQO_SMOKE_HARNESS_FOLLOWUP_PROMPT'] ? 270_000
    : env['HARNIQO_SMOKE_HARNESS_PROMPT'] || env['HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID'] ? 150_000 : 25_000;
}

// Dedicated qualification site only. Do not mix these synthetic turns with
// arbitrary instructions, account-denial checks or historical Run IDs.
export function nativeDrill(env: NodeJS.ProcessEnv) {
  const witness = env.HARNIQO_SMOKE_STOP_WITNESS;
  const hermes = env['HARNIQO_SMOKE_HERMES_DRILL'];
  const stop = env['HARNIQO_SMOKE_STOP_DRILL'];
  const approval = env['HARNIQO_SMOKE_APPROVAL_DRILL'];
  const model = env.HARNIQO_SMOKE_MODEL_DRILL;
  const modes = [hermes,stop,approval,model].filter(v=>v!==undefined);
  if (!modes.length && witness === undefined) return;
  const pair = /^(hermes|opencode|openclaw)-([a-f0-9]{8})$/u.exec(model ?? '');
  const write = /^(opencode|openclaw)-((?:allow|deny|expire|revoke)-[a-f0-9]{8})$/u.exec(approval ?? '');
  const native = /^(opencode|openclaw)-([a-f0-9]{8})$/u.exec(stop ?? '');
  const transfer = /^octop-([a-f0-9]{8})-to-(.+)$/u.exec(stop ?? '');
  const handoff = transfer?.[2];
  if (modes.length !== 1 || (model !== undefined && !pair) || (approval !== undefined && !write)
      || (stop !== undefined && !native && !handoff)) {
    throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  const harness = transfer ? 'octop' : pair?.[1] ?? native?.[1] ?? write?.[1] ?? 'hermes';
  const tag = pair ? 'model-'+pair[2] : transfer ? 'cancel-' + transfer[1] : native ? 'cancel-' + native[2] : write?.[2] ?? hermes ?? '';
  const deployment = env['HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID'];
  const match = /^(cancel|deny|allow|revoke|expire|require-task|require-project|model)-([a-f0-9]{8})$/u.exec(tag);
  if (!match || !deployment || !uuid.test(deployment) || (handoff && (!uuid.test(handoff) || handoff === deployment))
    || (match[1] === 'expire' && !write) || (match[1] === 'model' && !pair)
    || (witness !== undefined && (witness !== '1' || match[1] !== 'cancel' || handoff))
    || env['HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED']
    || Object.keys(env).some(k => k.startsWith('HARNIQO_SMOKE_HARNESS_') && k !== 'HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID')) {
    throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  const prompt = pair ? 'MODEL-'+harness+'-match-'+pair[2] : 'APPROVAL-' + harness + '-' + tag;
  const followup = 'APPROVAL-' + harness + '-again-' + match[2];
  return { harness, handoff, action: match[1], prompt, expected: pair ? 'confirmed-'+model : 'done-' + prompt,
    ...(pair && {followup:'MODEL-'+harness+'-mismatch-'+pair[2],followupExpected:'withheld-'+model}),
    ...(witness && {witness:true}),
    ...(match[1] === 'allow' && {output:approvalOutput(prompt)}),
    ...(match[1] === 'cancel' && { followup, followupExpected: 'done-' + followup }) };
}

// Only the installed stop drill uses these two checkpoints. The private
// driver checks the native writer independently before echoing each line.
export async function waitForStopWitness(phase:'active'|'released', runId:string,
  input:NodeJS.ReadableStream = process.stdin, output:NodeJS.WritableStream = process.stdout) {
  const tag = phase + ' ' + runId;
  const reader = createInterface({input,terminal:false});
  try {
    output.write('HARNIQO_STOP_WITNESS=' + tag + '\n');
    const reply = await reader.question('', {signal:AbortSignal.timeout(60000)});
    if (reply !== tag) throw new SmokeFailure('HARNESS_STOP_WITNESS_MISMATCH');
  } finally {
    reader.close();
  }
}

type SwitchTurn = {deploymentId:string; prompt:string; expected:string};

// Validate the full itinerary before issuing even the first potentially billed turn.
export function switchTurns(raw:string, first:string, available:string[]): SwitchTurn[] {
  let list: unknown;
  try { list = JSON.parse(raw); } catch { throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID'); }
  const seen = new Set([first]);
  if (!Array.isArray(list) || !list.length || list.length > 2) throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  return list.map(item => {
    const { deploymentId, prompt, expected } = item ?? {};
    if (typeof deploymentId !== 'string' || !uuid.test(deploymentId) || seen.has(deploymentId) || !available.includes(deploymentId)
      || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16384
      || typeof expected !== 'string' || !expected || expected.length > 256 * 1024) {
      throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
    }
    seen.add(deploymentId);
    return { deploymentId, prompt, expected };
  });
}

/** Native smoke runs in the real mounted renderer, through the same preload used by the UI. */
export async function inspectNativeWindow(window: BrowserWindow, runtime: MainRuntimeInfo, expectPackaged: boolean): Promise<object> {
  const renderer = await window.webContents.executeJavaScript(`(async () => {
    const deadline = performance.now() + 10000;
    while (!document.querySelector('[data-react-mounted="true"]')) {
      if (performance.now() > deadline) throw new Error('REACT_MOUNT_TIMEOUT');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return {
      rendered: true,
      title: document.title,
      url: location.href,
      runtime: await window.harniqo.getRuntimeInfo(),
      apiKeys: Object.keys(window.harniqo),
      localGate: await window.harniqo.readLocalReport(),
      updateGate: await window.harniqo.checkForUpdates(),
      environmentGate: await window.harniqo.environments({action:'leave'}),
      diagnosticGate: await window.harniqo.runDiagnostic({action:'preview',runId:'invalid'}),
      requireType: typeof window.require,
      processType: typeof window.process,
      connection: document.querySelector('[data-platform-state]').getAttribute('data-platform-state')
    };
  })()`) as {
    rendered: boolean; title: string; url: string; runtime: RuntimeInfo; apiKeys: string[]; localGate:{ok:boolean;error?:string}; updateGate:string; environmentGate:{ok:boolean;error?:string}; diagnosticGate:{ok:boolean;error?:string};
    requireType: string; processType: string; connection: string;
  };
  const security = {
    sandbox: renderer.runtime.rendererSecurity.sandboxed,
    contextIsolation: renderer.runtime.rendererSecurity.contextIsolated,
    nodeIntegration: renderer.requireType !== 'undefined',
    webSecurity: true,
    requireUnavailable: renderer.requireType === 'undefined',
    processUnavailable: renderer.processType === 'undefined',
    evidence: {
      sandbox: 'preload.process.sandboxed',
      contextIsolation: 'preload.process.contextIsolated',
      nodeIntegration: 'renderer.require absence; BrowserWindow configured false',
      webSecurity: 'BrowserWindow configured true',
    },
  };
  if (!renderer.rendered || renderer.title !== 'Harniqo' || renderer.url !== APP_URL || renderer.connection !== 'disconnected') throw new SmokeFailure('RENDERER_IDENTITY_MISMATCH');
  if (renderer.localGate.ok || renderer.localGate.error!=='user_action_required') throw new SmokeFailure('REPORT_GESTURE_REQUIRED');
  if (renderer.updateGate !== 'user_action_required') throw new SmokeFailure('UPDATE_GESTURE_REQUIRED');
  if (renderer.environmentGate.ok || renderer.environmentGate.error!=='user_action_required') throw new SmokeFailure('ENVIRONMENT_GESTURE_REQUIRED');
  if (renderer.diagnosticGate.ok || renderer.diagnosticGate.error!=='user_action_required') throw new SmokeFailure('DIAGNOSTIC_GESTURE_REQUIRED');
  if (renderer.apiKeys.sort().join(',') !== 'answerQuestion,changeDeploymentPreparation,changeMcpAuthorization,changeTeam,checkForUpdates,clearHarnessFiles,comparison,createProjectDeployment,createSessionBranch,dataset,deploymentRollout,editHarnessUpload,environments,experiment,exportTaskData,followHarnessRun,getRuntimeInfo,listApprovals,listDeploymentConfigurationHistory,listDeploymentConfigurationOptions,listDeploymentPreparations,listHarnessArtifacts,listHarnessDeployments,listHarnessInputs,listHarnessRuns,listManagementProjects,listMcpInstallations,listPreparationMembers,listProjectDeployments,listQuestions,listRuntimeReleases,listSessionBranches,listTasks,listWorkbenchProjects,markTaskRead,mcpSecret,modelSecret,onLoginChanged,onTaskNotice,previewHarnessArtifact,probePlatform,publishDeploymentRevision,readAudit,readBranchInputs,readDeploymentAdmission,readDeploymentConfiguration,readDeploymentLifecycle,readDeploymentPreparation,readHarnessRun,readHarnessRunEvents,readHarnessRunUsage,readHarnessUpload,readLocalReport,readProjectRunBudget,readSessionBranch,readSessionCapabilities,readTeam,recoverHarnessSubmission,removeHarnessFile,requestModelCheck,rerunHarnessRun,respondApproval,retentionSettings,retireConfigurationOption,runDiagnostic,saveDeploymentDraft,saveHarnessArtifact,selectHarnessFiles,selectWorkbenchProject,setDeploymentAdmission,signIn,signOut,startDeploymentPreparation,startHarnessRun,stopHarnessRun,taskDisposition,unfollowHarnessRun,usageLimits') {
    throw new SmokeFailure('PRELOAD_SURFACE_MISMATCH');
  }
  const { rendererSecurity: _rendererSecurity, ...reportedMain } = renderer.runtime;
  if (JSON.stringify(reportedMain) !== JSON.stringify(runtime) || runtime.appVersion !== runtime.version || runtime.isPackaged !== expectPackaged) throw new SmokeFailure('RUNTIME_IDENTITY_MISMATCH');
  if (!security.sandbox || !security.contextIsolation || security.nodeIntegration || !security.webSecurity || !security.requireUnavailable || !security.processUnavailable) throw new SmokeFailure('RENDERER_SECURITY_MISMATCH');
  const picker = localPicker(process.env,process.platform,runtime.isPackaged);
  const probe = { ...await inspectPlatformProbe(window),
    ...(picker && {localPicker:picker.type==='folder'?await inspectAuditFolder(window,picker.pin):await inspectLocalPicker(window)}) };
  submissions.count(); // Include late attempts during local sign-out.
  return { schemaVersion: 1, status: 'passed', sourceCommit: runtime.sourceCommit, sourceDirty: runtime.sourceDirty, sourceInputHash: runtime.sourceInputHash, rendered: true, runtime, security, renderer: { url: renderer.url, connection: renderer.connection }, probe };
}

// Only retain whether the native dialog returned the three public fixture
// names. In particular, a single wrong file must not pass the rejection case.
let pickerSelection: 'set'|'batch'|'cancelled'|'unexpected'|undefined;
export function observeReportSelection({canceled,filePaths}: Electron.OpenDialogReturnValue) {
  if(process.env.HARNIQO_SMOKE_LOCAL_PICKER!=='1') return;
  if(!canceled&&filePaths.length===181) {
    const names=new Set(filePaths.map(file=>basename(file)));
    pickerSelection=names.size===181&&[...names].filter(n=>n.startsWith('harniqo-audit-')).length===1&&
      [...names].filter(n=>n.startsWith('harniqo-verification-')).length===180?'batch':'unexpected';
    return;
  }
  pickerSelection=canceled && !filePaths.length?'cancelled':
    !canceled && filePaths.length===3 && filePaths.map(p=>basename(p)).sort().join('/')==='report.json/score.json/trace.json'
      ?'set':'unexpected';
}

// The isolated Linux installer test operates the OS picker. Do not inject a
// path or a dialog response here. Only return observations of the public fixture.
async function inspectLocalPicker(window:BrowserWindow) {
  window.show();
  const result = await window.webContents.executeJavaScript(`(async()=>{
    const button=document.querySelector('.local-reader button');
    if(!button || button.disabled || document.querySelector('.local-report')) return;
    button.click();
    const deadline=performance.now()+18000;
    let busy=false;
    while(performance.now()<deadline) {
      await new Promise(resolve=>setTimeout(resolve,40));
      if(button.disabled) {busy=true;continue;}
      if(!busy) return;
      const report=document.querySelector('dialog.local-report[open]');
      const error=document.querySelector('.local-reader [role=alert]');
      // showModal runs in an effect after the button is re-enabled. Never
      // treat a not-yet-open report as an OS cancellation.
      const cancelled=document.querySelector('.local-reader [role=status]')?.textContent==='已取消选择，未打开报告。';
      if(!report) {
        if(document.querySelector('dialog.local-report')) continue;
        if(error && !cancelled && error.textContent.includes('试验 1 · 评分结果或用量与已释放的评分预留不符'))
          return 'grade-release';
        if(error && !cancelled && error.textContent.includes('无法核对所选文件')) return 'rejected';
        if(cancelled && !error) return 'cancelled';
        continue;
      }
      if(!cancelled&&!error&&report.textContent.includes('已配对主评分证据 180 份，附加评审证据 0 份')) {
        if(!report.textContent.includes('20 项任务 × 3 个候选 × 3 次重复')) return;
        const next=[...report.querySelectorAll('button')].find(b=>b.textContent==='下一页');
        for(let page=1;page<=8;page++) {
          if(!next||next.disabled) return;
          next.click();
          while(performance.now()<deadline&&!report.textContent.includes('第 '+(page*20+1)+'–')) {
            await new Promise(resolve=>setTimeout(resolve,25));
          }
        }
        const grade=report.querySelector('button[aria-label="试验 180 的评分证据"]');
        const cost=report.querySelector('button[aria-label="试验 180 的费用明细"]');
        if(!grade||!cost||!next.disabled) return;
        grade.click();
        cost.click();
        while(performance.now()<deadline) {
          await new Promise(resolve=>setTimeout(resolve,30));
          const evidence=report.querySelector('.local-evidence');
          const bill=report.querySelector('table[aria-label="试验 180 的执行与评分账单"]');
          if(!evidence||!bill) continue;
          const id=evidence.querySelector('code')?.textContent;
          if(id&&bill.textContent.includes('评分 ID · '+id)&&evidence.textContent.includes('主评分证据 · 通过 · 1 分')&&
             evidence.textContent.includes('回复 SHA-256 · '+'f'.repeat(64))) return 'batch';
          return;
        }
        return;
      }
      const trace=report.querySelector('button[aria-label="试验 1 的脱敏轨迹"]');
      if(cancelled || error || !trace || !report.textContent.includes('文本精确匹配 · 通过 · 1 分')) return;
      const grade=report.querySelector('button[aria-label="试验 1 的评分证据"]');
      if(!grade || !report.textContent.includes('已配对主评分证据 1 份，附加评审证据 0 份')) return;
      grade.click();
      trace.click();
      while(performance.now()<deadline) {
        await new Promise(resolve=>setTimeout(resolve,40));
        const timeline=report.querySelector('.local-trace');
        const proof=report.querySelector('.local-evidence');
        if(!timeline || !proof) continue;
        if(!proof.textContent.includes('主评分证据 · 通过 · 1 分') ||
          !proof.textContent.includes('00000000-0000-4000-8000-000000000022') ||
          !proof.textContent.includes('规则 SHA-256 · '+'a'.repeat(64)) ||
          !proof.textContent.includes('已强制停止并确认实例不存在')) return;
        // The trace sits inside a trial table's tbody. Only count the
        // inner event body's own rows, never its header or the parent.
        const rows=timeline.querySelectorAll(':scope > table > tbody > tr');
        if(rows.length===1 && rows[0].cells[0].textContent==='2' &&
          timeline.textContent.includes('前 1 条事件已裁剪') &&
          rows[0].cells[3].textContent==='回复片段' && rows[0].cells[4].textContent==='3 字符') return 'matched';
        return;
      }
    }
  })()`,true);
  if(pickerSelection!==(result==='cancelled'||result==='batch'?result:'set')) throw new SmokeFailure('REPORT_PICKER_SELECTION_MISMATCH');
  if(!['matched','cancelled','rejected','grade-release','batch'].includes(result)) throw new SmokeFailure('REPORT_PICKER_VIEW_MISMATCH');
  return result;
}

async function inspectPlatformProbe(window: BrowserWindow) {
  const origin = process.env['HARNIQO_SMOKE_DISCOVERY_ORIGIN'];
  const badCertificate = process.env['HARNIQO_SMOKE_BAD_CERTIFICATE_ORIGIN'];
  const httpOrigin = process.env['HARNIQO_SMOKE_HTTP_DISCOVERY_ORIGIN'];
  const unconfiguredOrigin = process.env['HARNIQO_SMOKE_UNCONFIGURED_DISCOVERY_ORIGIN'];
  const loginOrigin = process.env['HARNIQO_SMOKE_LOGIN_ORIGIN'];
  const harnessRequested = receiptDrill(process.env) !== undefined || process.env.HARNIQO_SMOKE_COMPARISON_DRILL !== undefined
    || mixedDrill(process.env) !== undefined
    || process.env['HARNIQO_SMOKE_HARNESS_PROMPT'] !== undefined
    || process.env['HARNIQO_SMOKE_HERMES_DRILL'] !== undefined
    || process.env['HARNIQO_SMOKE_STOP_DRILL'] !== undefined
    || process.env['HARNIQO_SMOKE_APPROVAL_DRILL'] !== undefined
    || process.env.HARNIQO_SMOKE_MODEL_DRILL !== undefined
    || process.env['HARNIQO_SMOKE_HARNESS_SWITCH'] !== undefined
    || process.env['HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID'] !== undefined
    || process.env['HARNIQO_SMOKE_HARNESS_RESTORE_APPROVAL'] !== undefined
    || process.env['HARNIQO_SMOKE_HARNESS_EXIT_AFTER_ACCEPT'] === '1'
    || process.env['HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED'] === '1';
  if (harnessRequested && !loginOrigin) throw new SmokeFailure('HARNESS_SMOKE_LOGIN_REQUIRED');
  const denied = await window.webContents.executeJavaScript(
    `window.harniqo.probePlatform(${JSON.stringify(origin ?? httpOrigin ?? 'https://localhost:10050')})`,
  ) as { error?: string };
  if (denied.error !== 'user_action_required') throw new SmokeFailure('PROBE_ACTIVATION_MISMATCH');
  const deniedLogin = await window.webContents.executeJavaScript(
    `window.harniqo.signIn(${JSON.stringify(loginOrigin ?? 'https://localhost:10050')})`,
  ) as { error?: string };
  if (deniedLogin.error !== 'user_action_required') throw new SmokeFailure('LOGIN_ACTIVATION_MISMATCH');
  const deniedRun = await window.webContents.executeJavaScript(
    "window.harniqo.startHarnessRun('deployment', 'hello', 'key')",
  ) as { error?: string };
  if (deniedRun.error !== 'user_action_required') throw new SmokeFailure('RUN_ACTIVATION_MISMATCH');
  for (const read of ['window.harniqo.listHarnessDeployments()', 'window.harniqo.listWorkbenchProjects()', 'window.harniqo.readAudit({project_id:null})',
    "window.harniqo.selectWorkbenchProject('foreign')"]) {
    const anonymous = await window.webContents.executeJavaScript(read) as { error?: string };
    if (anonymous.error !== 'sign_in_required') throw new SmokeFailure('WORKBENCH_SIGN_IN_REQUIRED');
  }
  for (const write of [
    "window.harniqo.markTaskRead('run',1)",
    "window.harniqo.previewHarnessArtifact('run','artifact','digest',1)",
    "window.harniqo.editHarnessUpload(crypto.randomUUID())",
    "window.harniqo.startDeploymentPreparation('project', 'deployment', 'member', 'revision', crypto.randomUUID())",
    "window.harniqo.changeDeploymentPreparation('project', 'deployment', 'operation', 'cleanup', 1, crypto.randomUUID())",
    "window.harniqo.saveDeploymentDraft('project', 'deployment', 'option', 0, crypto.randomUUID())",
    "window.harniqo.requestModelCheck('project', 'deployment', 'option', 1, crypto.randomUUID())",
    "window.harniqo.mcpSecret('project', {}, {key:crypto.randomUUID(),revision:'b'.repeat(64)})",
    "window.harniqo.modelSecret('project', 'deployment', 'secret', {key:crypto.randomUUID(),revision:'a'.repeat(64)})",
    "window.harniqo.retireConfigurationOption('project', 'deployment', 'option', 1, crypto.randomUUID())",
    "window.harniqo.publishDeploymentRevision('project', 'deployment', 1, crypto.randomUUID())",
    "window.harniqo.setDeploymentAdmission('deployment', 'draining', 1, crypto.randomUUID())",
  ]) {
    const denied = await window.webContents.executeJavaScript(write) as { error?: string };
    if (denied.error !== 'user_action_required') throw new SmokeFailure('DEPLOYMENT_MANAGEMENT_ACTIVATION_MISMATCH');
  }
  const anonymousAdmission = await window.webContents.executeJavaScript("window.harniqo.readDeploymentAdmission('deployment')") as { error?: string };
  if (anonymousAdmission.error !== 'sign_in_required') throw new SmokeFailure('ADMISSION_SIGN_IN_REQUIRED');
  const anonymousBudget = await window.webContents.executeJavaScript("window.harniqo.readProjectRunBudget('deployment')") as { error?: string };
  if (anonymousBudget.error !== 'sign_in_required') throw new SmokeFailure('BUDGET_SIGN_IN_REQUIRED');
  const anonymousHistory = await window.webContents.executeJavaScript("window.harniqo.listHarnessRuns('deployment')") as { error?: string };
  if (anonymousHistory.error !== 'sign_in_required') throw new SmokeFailure('WORKBENCH_HISTORY_SIGN_IN_REQUIRED');
  const profiles = await window.webContents.executeJavaScript(
    "window.harniqo.environments({action:'list'})") as {ok:boolean;environments?:unknown[]};
  const anonymousSave = await window.webContents.executeJavaScript(
    "window.harniqo.environments({action:'save',name:'smoke'})", true) as {ok:boolean;error?:string};
  if (!profiles.ok || profiles.environments?.length !== 0 || anonymousSave.ok || anonymousSave.error !== 'invalid_environment')
    throw new SmokeFailure('ENVIRONMENT_SIGN_IN_REQUIRED');
  if (Boolean(origin) !== Boolean(badCertificate)) throw new SmokeFailure('PROBE_SMOKE_ORIGINS_REQUIRED');
  if (httpOrigin && !httpOrigin.startsWith('http://')) throw new SmokeFailure('PROBE_SMOKE_HTTP_ORIGIN_REQUIRED');

  const submit = async (address: string, expected: string) => window.webContents.executeJavaScript(`(async () => {
    const input = document.querySelector('#platform-address');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(address)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.form.requestSubmit();
    const deadline = performance.now() + 7000;
    const section = input.closest('[data-platform-state]');
    const expected = ${JSON.stringify(expected)};
    while (performance.now() < deadline) {
      if (expected === 'discovered' ? section.dataset.platformState === 'discovered'
        : section.querySelector('[data-probe-error]')?.dataset.probeError === expected) return true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  })()`, true) as Promise<boolean>;
  if (origin && badCertificate) {
    if (!await submit(origin, 'discovered')) throw new SmokeFailure('PLATFORM_DISCOVERY_SMOKE_FAILED');
    if (!await submit(badCertificate, 'certificate_rejected')) throw new SmokeFailure('PLATFORM_CERTIFICATE_SMOKE_FAILED');
  }
  if (httpOrigin && !await submit(httpOrigin, 'discovered')) throw new SmokeFailure('PLATFORM_HTTP_DISCOVERY_SMOKE_FAILED');
  if (unconfiguredOrigin && !await submit(unconfiguredOrigin, 'identity_not_configured')) {
    throw new SmokeFailure('PLATFORM_UNCONFIGURED_DISCOVERY_SMOKE_FAILED');
  }
  let login: Awaited<ReturnType<typeof inspectBrowserSignIn>> | undefined;
  if (loginOrigin) {
    if (!await submit(loginOrigin, 'discovered')) throw new SmokeFailure('LOGIN_DISCOVERY_SMOKE_FAILED');
    login = await inspectBrowserSignIn(window, loginOrigin);
  }
  return {
    userActionRequired: true,
    ...(origin ? { discovered: true, certificateRejected: true } : {}),
    ...(httpOrigin ? { httpDiscovered: true } : {}),
    ...(unconfiguredOrigin ? { identityPending: true } : {}),
    ...(login ? { browserLogin: true, ...login } : {}),
  };
}

async function inspectBrowserSignIn(window: BrowserWindow, origin: string) {
  const http = origin.startsWith('http://');
  const issuer = process.env['HARNIQO_SMOKE_LOGIN_ISSUER'];
  const clientId = process.env['HARNIQO_SMOKE_LOGIN_CLIENT_ID'];
  const apiOrigin = process.env['HARNIQO_SMOKE_API_ORIGIN'];
  if (apiOrigin && (!/^https:\/\/[^/@?#\\\s]+\/?$/u.test(apiOrigin) || !URL.parse(apiOrigin)?.hostname)) {
    throw new SmokeFailure('HARNESS_SMOKE_API_ORIGIN_INVALID');
  }
  if (http) {
    if (!issuer || !clientId) throw new SmokeFailure('LOGIN_SMOKE_CONFIRMATION_REQUIRED');
    const wrongConfirmations = [undefined, { issuer, clientId: clientId + '-wrong' },
      { issuer: 'https://wrong.example.invalid', clientId }];
    for (const confirmation of wrongConfirmations) {
      const mismatch = await window.webContents.executeJavaScript(
        `window.harniqo.signIn(${JSON.stringify(origin)}, ${JSON.stringify(confirmation)})`, true,
      ) as { error?: string };
      if (mismatch.error !== 'identity_mismatch') throw new SmokeFailure('LOGIN_CONFIRMATION_BYPASSED');
    }
  }
  const state = await window.webContents.executeJavaScript(`(async () => {
    const setValue = (id, value) => {
      const input = document.querySelector(id);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    if (${http}) {
      setValue('#identity-issuer', ${JSON.stringify(issuer)});
      setValue('#identity-client-id', ${JSON.stringify(clientId)});
      if (${JSON.stringify(apiOrigin)} !== undefined) setValue('#identity-api-origin', ${JSON.stringify(apiOrigin)});
    }
    document.querySelector('#platform-login').requestSubmit();
    const deadline = performance.now() + 20000;
    while (performance.now() < deadline) {
      const login = document.querySelector('[data-login-state]');
      if (login.dataset.loginState === 'signed_in') return 'signed_in';
      if (login.dataset.loginState === 'error') return login.querySelector('[data-login-error]')?.dataset.loginError;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return 'timeout';
  })()`, true);
  if (state !== 'signed_in') throw new SmokeFailure('LOGIN_SMOKE_FAILED');
  const identityOnly = http && !apiOrigin;
  if (identityOnly && !await window.webContents.executeJavaScript(`
    !!document.querySelector('#complete-connection') && !document.querySelector('.workbench, .workbench-link')
  `)) throw new SmokeFailure('IDENTITY_ONLY_VIEW_FAILED');
  const workbench = await inspectHarnessWorkbench(window);
  if (workbench && 'exitAfterAccept' in workbench) return { workbench, signedOutLocally: false };
  const signedOut = await window.webContents.executeJavaScript(`(async () => {
    document.querySelector('#platform-sign-out').click();
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      if (document.querySelector('[data-login-state]')?.dataset.loginState === 'signed_out') return true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  })()`, true);
  if (!signedOut) throw new SmokeFailure('LOCAL_SIGN_OUT_SMOKE_FAILED');
  if (identityOnly && !await window.webContents.executeJavaScript(`
    document.querySelector('#identity-issuer')?.value === ${JSON.stringify(issuer)} &&
    document.querySelector('#identity-client-id')?.value === ${JSON.stringify(clientId)} &&
    document.querySelector('#identity-api-origin:enabled:read-write')?.value === ''
  `)) throw new SmokeFailure('IDENTITY_ONLY_RECOVERY_FAILED');
  return { ...(workbench ? { workbench } : {}), ...(identityOnly && { apiAddressRecovery: true }), signedOutLocally: true };
}

async function inspectHarnessWorkbench(window: BrowserWindow) {
  const ack = ackDrill(process.env);
  const receipt = receiptDrill(process.env);
  const fixture = inputDrill(process.env);
  const comparison = comparisonDrill(process.env);
  const mixed = mixedDrill(process.env);
  const drill = nativeDrill(process.env);
  const prompt = drill?.prompt ?? process.env['HARNIQO_SMOKE_HARNESS_PROMPT'];
  const expected = drill?.expected ?? process.env['HARNIQO_SMOKE_HARNESS_EXPECT_REPLY'];
  const followupPrompt = drill?.followup ?? process.env['HARNIQO_SMOKE_HARNESS_FOLLOWUP_PROMPT'];
  const followupExpected = drill?.followupExpected ?? process.env['HARNIQO_SMOKE_HARNESS_FOLLOWUP_EXPECT_REPLY'];
  const deploymentId = process.env['HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID'];
  const expectDenied = process.env['HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED'] === '1';
  const exitAfterAccept = process.env['HARNIQO_SMOKE_HARNESS_EXIT_AFTER_ACCEPT'] === '1';
  const restoredId = process.env['HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID'];
  const olderId = process.env['HARNIQO_SMOKE_HARNESS_RESTORE_OLDER_RUN_ID'];
  const olderExpected = process.env['HARNIQO_SMOKE_HARNESS_RESTORE_OLDER_EXPECT_REPLY'];
  const exerciseReconnect = process.env['HARNIQO_SMOKE_HARNESS_RESTORE_RECONNECT'] === '1';
  const switches = process.env['HARNIQO_SMOKE_HARNESS_SWITCH'];
  const approval = process.env['HARNIQO_SMOKE_HARNESS_RESTORE_APPROVAL'];
  if (approval !== undefined && (!/^APPROVAL-hermes-deny-[a-f0-9]{8}$/u.test(approval)
    || !deploymentId || !restoredId || !uuid.test(restoredId) || expectDenied || exitAfterAccept
    || [prompt, expected, followupPrompt, followupExpected, olderId, olderExpected, switches,
      process.env['HARNIQO_SMOKE_HARNESS_RESTORE_USAGE_MODEL']].some(value => value !== undefined))) {
    throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  if (switches !== undefined && (!deploymentId || !prompt || exitAfterAccept || expectDenied || restoredId !== undefined
    || followupPrompt !== undefined || followupExpected !== undefined)) throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  if (!receipt && !comparison && !mixed && prompt === undefined && restoredId === undefined && !expectDenied) {
    if (expected !== undefined || followupPrompt !== undefined || followupExpected !== undefined
      || exitAfterAccept || olderId !== undefined || olderExpected !== undefined || exerciseReconnect) {
      throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
    }
    return;
  }
  if (expectDenied && (prompt !== undefined || expected !== undefined || followupPrompt !== undefined
    || followupExpected !== undefined || exitAfterAccept || restoredId !== undefined
    || olderId !== undefined || olderExpected !== undefined || exerciseReconnect)) {
    throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  if (deploymentId && !uuid.test(deploymentId)) {
    throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  const catalog = await window.webContents.executeJavaScript(`(async () => {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const workspace = document.querySelector('[data-catalog-state]');
      if (workspace?.dataset.catalogState === 'error') return { status: 'error' };
      if (workspace?.dataset.catalogState === 'loaded') {
        const projects = document.querySelector('#workbench-project');
        if (projects && !projects.value) {
          if (${JSON.stringify(expectDenied)}) return {status:'loaded', deployments:[], formPresent:true};
          const listing = await window.harniqo.listHarnessDeployments();
          const target = listing.ok && listing.deployments.find(t => t.id === ${JSON.stringify(deploymentId ?? null)});
          if (!target) return {status:'loaded', deployments:[], formPresent:false};
          projects.value = target.organizationId + '/' + target.projectId;
          if (!projects.value) return {status:'error'};
          projects.dispatchEvent(new Event('change', {bubbles:true}));
          await new Promise(resolve => setTimeout(resolve, 50));
          continue;
        }
        const select = document.querySelector('#harness-deployment');
        return {
          status: 'loaded',
          deployments: select ? Array.from(select.options).filter(option => option.value).map(option => option.value) : [],
          formPresent: Boolean(document.querySelector('#harness-submit'))
        };
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { status: 'timeout' };
  })()`) as { status: string; deployments?: string[]; formPresent?: boolean };
  if (catalog.status !== 'loaded' || !catalog.deployments) throw new SmokeFailure('HARNESS_CATALOG_SMOKE_FAILED');
  if (expectDenied) {
    if (catalog.deployments.length !== 0 || catalog.formPresent) throw new SmokeFailure('HARNESS_UNAUTHORIZED_CATALOG_VISIBLE');
    return { accessDenied: true, deploymentsVisible: 0 };
  }
  const selected = deploymentId ?? (catalog.deployments.length === 1 ? catalog.deployments[0] : undefined);
  if (!selected || !catalog.deployments.includes(selected) || !catalog.formPresent) {
    throw new SmokeFailure('HARNESS_SMOKE_DEPLOYMENT_REQUIRED');
  }
  if (drill?.action === 'require-task' || drill?.action === 'require-project') {
    await openHistory(window, selected);
    const mandatory = drill.action === 'require-project';
    await checkMissingApproval(window, selected, drill.prompt, mandatory);
    return {deploymentId:selected,approvalRequiredBy:mandatory?'project':'task',draftRetained:true,
      blockedBeforeSubmit:true,submittedRuns:submissions.count()};
  }
  if (receipt) {
    if (catalog.deployments.length !== 1) throw new SmokeFailure('RECEIPT_CATALOG_MISMATCH');
    await openHistory(window, selected);
    if (receipt==='dataset') {
      const {dataset}=await inspectMatrix(window,null);
      return {deploymentId:selected,receipt,observed:dataset,submittedRuns:submissions.count()};
    }
    if (receipt!=='recover' && receipt!=='version') submissions.allowTurn();
    const observed=await window.webContents.executeJavaScript(`(async () => {
      const submit=${receipt!=='recover'};
      const live=${receipt==='live'};
      const version=${receipt==='version'};
      const pending=()=>document.querySelector('section[aria-label="核对上次提交"]');
      const text=document.querySelector('#harness-input');
      if (submit) {
        if (pending() || !text || text.disabled || text.value || document.querySelector('[data-history-run-id]')) return;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(text,'AC-04 receipt');
        text.dispatchEvent(new Event('input',{bubbles:true}));
      }
      const deadline=performance.now()+9000;
      let acted=false, queries=0;
      while (performance.now()<deadline) {
        if (document.querySelector('#harness-deployment')?.value!==${JSON.stringify(selected)}) return;
        if (!acted) {
          const button=submit ? document.querySelector('#harness-submit:enabled') : pending()?.querySelector('button:enabled');
          if (button && (submit || button.textContent==='查询上次提交')) {
            acted=true;
            button.click();
          }
        } else if (version) {
          const required=Array.from(document.querySelectorAll('[role="alert"]')).some(node=>
            node.textContent.includes('要求客户端至少为 0.1.10。') && node.textContent.includes('重新登录'));
          if (required && text.isConnected && !text.disabled && text.value==='AC-04 receipt' && !pending()
              && !document.querySelector('[data-history-run-id]')) return 'upgrade_required';
        } else if (submit && queries<2) {
          const notice=document.querySelector('.workbench-notice .probe-error')?.textContent;
          if (notice?.includes('尚未确认服务器是否受理') && (!queries || notice.includes('组织请求过于频繁'))) {
            if (!live) return 'unconfirmed';
            const lookup=Array.from(document.querySelectorAll('button:enabled')).find(b=>b.textContent==='仅查询回执');
            if (!lookup || !text.disabled || text.value!=='AC-04 receipt' || document.querySelector('#harness-submit:enabled')) return;
            queries++;
            lookup.click();
          }
        } else if (!pending()) {
          const run=document.querySelector('[data-run-state="accepted"]');
          if (run?.querySelector('.workbench-turn p')?.textContent==='AC-04 receipt'
              && (!live || (!text.value && !document.querySelector('.workbench-notice .probe-error')))) return run.dataset.runId;
        }
        await new Promise(resolve=>setTimeout(resolve,50));
      }
    })()`,true);
    if (receipt==='version' ? observed!=='upgrade_required' : receipt==='submit' ? observed!=='unconfirmed' : !uuid.test(observed))
      throw new SmokeFailure('RECEIPT_VIEW_MISMATCH');
    return {deploymentId:selected,receipt,observed,submittedRuns:submissions.count()};
  }
  if (mixed) {
    if (!catalog.deployments.includes(mixed.pluginId) || (mixed.site && catalog.deployments.length!==2))
      throw new SmokeFailure('HARNESS_MIXED_CATALOG_MISMATCH');
    const opened = ['accept','trace','followup','reopen'].includes(mixed.phase) ? mixed.pluginId : selected;
    await openHistory(window, opened);
    if ((!mixed.site && mixed.phase === 'offer') || mixed.phase === 'accept' || mixed.phase === 'followup') submissions.allowTurn();
    const result = await inspectMixed(window, mixed);
    return {deploymentId:opened, directSubmissions:submissions.count(), mixed:result};
  }
  if (comparison) {
    if (catalog.deployments.length !== 3 || !Object.values(comparison.targets).every(id => catalog.deployments!.includes(id))) {
      throw new SmokeFailure('HARNESS_COMPARISON_CATALOG_MISMATCH');
    }
    await openHistory(window, selected);
    const inspect = comparison.tag.startsWith('orders-') ? inspectOrders :
      comparison.tag === 'starter20' ? inspectMatrix : inspectComparison;
    const result = await inspect(window, comparison);
    return { deploymentId: selected, directSubmissions: submissions.count(), ...result };
  }
  if (restoredId !== undefined) {
    if (approval !== undefined) {
      await openHistory(window, selected);
      const pending = await readPendingApproval(window, restoredId, approval);
      if (exerciseReconnect) {
        await interruptApprovalRead(window, restoredId);
        const recovered = await readPendingApproval(window, restoredId, approval);
        if (pending.attemptId !== recovered.attemptId || pending.deadline !== recovered.deadline) {
          throw new SmokeFailure('HARNESS_APPROVAL_REPLACED');
        }
      }
      return { deploymentId: selected, restoredApproval: pending, latestRestoredAutomatically: true,
        submittedRuns: submissions.count(), approvalReadInterrupted: exerciseReconnect };
    }
    if (prompt !== undefined || exitAfterAccept || followupPrompt !== undefined || followupExpected !== undefined
      || !uuid.test(restoredId) || !expected || expected.length > 256 * 1024
      || (olderId === undefined) !== (olderExpected === undefined)
      || (exerciseReconnect && !olderId)
      || (olderId !== undefined && (!uuid.test(olderId) || olderId === restoredId || !olderExpected || olderExpected.length > 256 * 1024))) {
      throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
    }
    await openHistory(window, selected);
    const restoredRuns = [await readHistoryRun(window, restoredId, expected, false, ack === 'read')];
    const timeline = ack === 'read' ? await inspectTimeline(window, restoredId) : undefined;
    if (fixture) await verifyInputPreview(window, restoredId, fixture);
    if (fixture?.output) await saveRestoredArtifact(window, restoredId, fixture.output);
    if (olderId && olderExpected) {
      if (exerciseReconnect) await interruptHistoryRead(window, olderId);
      restoredRuns.push(await readHistoryRun(window, olderId, olderExpected, !exerciseReconnect));
    }
    return { deploymentId: selected, restoredRuns, latestRestoredAutomatically: true, submittedRuns: submissions.count(),
      ...(timeline && {timeline, reopenedRunning:true}),
      ...(fixture && { inputPreviewSha256: fixture.sha256 }),
      ...(fixture?.output && { savedOutputSha256: fixture.output.sha256 }),
      ...(exerciseReconnect ? { reconnected: true, snapshotRequestInterrupted: true } : {}),
      ...(process.env['HARNIQO_SMOKE_HARNESS_RESTORE_USAGE_MODEL'] !== undefined && { restoredUsageMatched: true }) };
  }
  if (olderId !== undefined || olderExpected !== undefined || exerciseReconnect || (exitAfterAccept && (expected !== undefined
    || followupPrompt !== undefined || followupExpected !== undefined))) throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  const handoff = drill?.handoff;
  if (handoff) {
    if (!catalog.deployments.includes(handoff) || !await window.webContents.executeJavaScript(`(async () => {
      const {deployments} = await window.harniqo.listHarnessDeployments();
      const source = deployments?.find(d => d.id === '${selected}');
      const target = deployments?.find(d => d.id === '${handoff}');
      return source?.harness === 'octop' && source.canUpload && target?.harness === 'opencode'
        && target.projectId === source.projectId && target.sessionId !== source.sessionId
        && target.handoffMode === 'fresh' && target.canSubmit && target.canUpload;
    })()`)) throw new SmokeFailure('HARNESS_HANDOFF_UNAVAILABLE');
  }
  const turns = [[prompt, expected]];
  if (followupPrompt !== undefined || followupExpected !== undefined) turns.push([followupPrompt, followupExpected]);
  if (turns.some(([input, reply]) => !input?.trim() || input.length > 16384 || (!exitAfterAccept && (!reply || reply.length > 256 * 1024)))) {
    throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  }
  const itinerary = turns.map(([prompt, expected]) => ({ deploymentId: selected, prompt, expected }));
  if (switches !== undefined) itinerary.push(...switchTurns(switches, selected, catalog.deployments));
  if (handoff) itinerary.push({deploymentId:handoff,prompt:handoffSummary+'\n\n'+followupPrompt,expected:'East=55,West=60'});
  const runs: ({ runId: string; state: 'failed'; continuationRefused: true }
    | {runId:string; state:'failed'; diagnostic:'model_mismatch'; replyWithheld:true}
    | { runId: string; state: 'succeeded'; replyMatched: true; deploymentId?: string }
    | { runId: string; state: 'cancelled'; waitExplained: boolean })[] = [];
  let current: string | undefined;
  for (const {deploymentId: target, prompt: input, expected: reply} of itinerary) {
    const receiving = target === handoff;
    if (!receiving && current !== target) await openHistory(window, target);
    current = target;
    if (fixture) await pickInput(window, fixture);
    const previousRunId = runs.at(-1)?.runId;
    const cancelFirst = drill?.action === 'cancel' && !previousRunId;
    if (handoff && !cancelFirst && !receiving) {
      submissions.requireUpload(orders);
      await pickInput(window,orders);
    }
    const decision = drill && drill.action !== 'cancel' && drill.action !== 'model';
    const mismatch = drill?.action === 'model' && !!previousRunId;
    const resume = !handoff && drill?.action === 'cancel' && !!previousRunId;
    submissions.allowTurn();
    const result = await window.webContents.executeJavaScript(`(async () => {
      const text = document.querySelector('#harness-input');
      const button = document.querySelector('#harness-submit');
      if (!text || !button || text.disabled) return { status: 'form_unavailable' };
      if (${!!drill && !handoff} && !(await window.harniqo.listHarnessDeployments()).deployments?.some(
        d => d.id === ${JSON.stringify(target)} && d.harness === ${JSON.stringify(drill?.harness)})) return { status: 'form_unavailable' };
      const knownRuns = new Set(Array.from(document.querySelectorAll('[data-history-run-id]'), item => item.dataset.historyRunId));
      knownRuns.add(document.querySelector('[data-run-id]')?.dataset.runId);
      knownRuns.add(${JSON.stringify(previousRunId)});
      if (!${receiving}) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(text, ${JSON.stringify(input)});
        text.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (!document.querySelector('.command-form input[type=checkbox]:checked')
        || !document.querySelector('.session-branches')?.textContent.includes(${JSON.stringify(previousRunId)})) {
        return { status: 'form_unavailable' };
      }
      // History and capability checks complete independently. Never enable a disabled control or resubmit.
      const readyDeadline = performance.now() + 10000;
      while (button.disabled && performance.now() < readyDeadline) await new Promise(resolve => setTimeout(resolve, 50));
      if (button.disabled || !button.isConnected || !text.isConnected || text.value !== ${JSON.stringify(input)}
        || document.querySelector('#harness-deployment')?.value !== ${JSON.stringify(target)}) return { status: 'form_unavailable' };
      ${mismatch ? `return (${observeModelRefusal.toString()})(text.form, knownRuns, ${JSON.stringify(input)}, ${JSON.stringify(reply)});` : ''}
      text.form.requestSubmit();
      const deadline = performance.now() + ${resume ? 410000 : fixture ? 150000 : 95000};
      let observedRunId;
      let observedRunState;
      let started;
      let retried = false;
      while (performance.now() < deadline) {
        const section = document.querySelector('[data-run-state]');
        const runId = section?.dataset.runId;
        if (runId && !knownRuns.has(runId)) {
          const state = section.dataset.runState;
          observedRunId = runId;
          observedRunState = state;
          if (${!!decision} && state === 'waiting_approval') return { status: 'pending', runId };
          if (${cancelFirst}) {
            const stop = section.querySelector('#harness-stop:enabled');
            if (state === 'running') started ??= performance.now();
            if (stop && state === 'running' && performance.now() - started >= 3000
              && section.querySelector('.workbench-turn p')?.textContent === ${JSON.stringify(input)}) {
              return {status:'ready_to_cancel', runId};
            }
          }
          if (${ack === 'submit'} && retried && state === 'running'
            && section.querySelector('.workbench-turn p')?.textContent === ${JSON.stringify(input)}) {
            return { status:'accepted_in_flight',runId,runState:state };
          }
          if (${exitAfterAccept && !ack} && ['accepted', 'queued', 'provisioning', 'running'].includes(state)) {
            return { status: 'accepted_in_flight', runId, runState: state };
          }
          if (state === 'succeeded') {
            return { status: state, runId, runState: state, replyMatched: section.querySelector('.workbench-reply p')?.textContent === ${JSON.stringify(reply)} };
          }
          if (state === 'failed' || state === 'cancelled') return { status: state, runId, runState: state };
        }
        const notice = document.querySelector('.workbench > .workbench-notice');
        if (${ack === 'submit'} && !retried && notice?.querySelector('.probe-error')?.textContent.startsWith('尚未确认服务器是否受理。')) {
          const retry = [...notice.querySelectorAll('button:enabled')].find(b=>b.textContent==='按原编号重试下发');
          if (retry && document.querySelector('#harness-deployment')?.value === ${JSON.stringify(target)}) {
            retried = true;
            retry.click();
          }
        } else if (document.querySelector('.workbench > .probe-error') || notice) {
          return { status: 'submission_unconfirmed', runId: observedRunId, runState: observedRunState };
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return { status: 'timeout', runId: observedRunId, runState: observedRunState };
    })()`, true) as { status: string; runId?: string; runState?: string; replyMatched?: boolean };
    if (result.runId && uuid.test(result.runId)) {
      if (mismatch) {
        if (result.status !== 'model_refused') throw dialogueError(result);
        runs.push({runId:result.runId,state:'failed',diagnostic:'model_mismatch',replyWithheld:true});
        continue;
      }
      if (cancelFirst && result.status === 'ready_to_cancel') {
        const waitExplained = drill.harness === 'hermes';
        if (drill.witness) await waitForStopWitness('active',result.runId);
        await cancelRunningTurn(window, result.runId, drill.prompt, waitExplained);
        if (drill.witness) await waitForStopWitness('released',result.runId);
        runs.push({runId: result.runId, state: 'cancelled', waitExplained});
        continue;
      }
      if (decision && input && reply && result.status === 'pending') {
        const pending = await readPendingApproval(window, result.runId, input);
        const choice = drill.action === 'expire' ? undefined : drill.action === 'allow' ? 'allow' : 'deny';
        const revoked = drill.action === 'revoke';
        if (choice) await observeDecision(window, pending, choice, revoked);
        const outcome = revoked ? {attemptedDecision:choice,accessDenied:true,staleActionsRemoved:true}
          : choice ? {decision:choice} : {expired:true,staleActionsRemoved:true};
        if (drill.harness !== 'hermes' && choice !== 'allow') {
          const waitForExpiry = !choice || revoked;
          if (waitForExpiry) await observeApprovalDeadline(window,pending,revoked);
          // OpenCode fails on explicit denial but waits for Stop on timeout.
          const stop = waitForExpiry && drill.harness === 'opencode';
          if (stop) await cancelRunningTurn(window,result.runId,input,false,'waiting_approval');
          const completed = await verifyNoOutput(window,result.runId,
            stop ? 'cancelled' : drill.harness === 'opencode' ? 'failed' : 'succeeded');
          if (completed.state === 'succeeded') await readHistoryRun(window,result.runId,reply,false);
          return {deploymentId:selected,pending,completed,...outcome,...(stop && {cancelledAfterDeadline:true}),
            submittedRuns:submissions.count(),published:0};
        }
        const completed = await readHistoryRun(window, result.runId, reply, false);
        if (drill.output) {
          await saveRestoredArtifact(window,result.runId,drill.output);
          return {deploymentId:selected,pending,completed,decision:choice,submittedRuns:submissions.count(),
            savedOutputSha256:drill.output.sha256};
        }
        return { deploymentId: selected, pending, completed, submittedRuns: submissions.count(), ...outcome };
      }
      if (drill && (cancelFirst || decision)) throw dialogueError(result);
      if (exitAfterAccept && result.status === 'accepted_in_flight') {
        if (ack === 'submit') return {deploymentId:selected,exitAfterAccept:true,runId:result.runId,state:result.runState,
          recoveredCommandId:submissions.confirmRecovery(result.runId),submittedRuns:submissions.count()};
        return { deploymentId: selected, exitAfterAccept: true, runId: result.runId, state: result.runState };
      }
      if (handoff && !receiving) {
        if (result.status !== 'failed' || !input) throw dialogueError(result);
        await verifyInputPreview(window,result.runId,orders,'failed');
        await reserveHandoff(window,result.runId,handoff,input);
        runs.push({runId:result.runId,state:'failed',continuationRefused:true});
        continue;
      }
      if (!exitAfterAccept && result.status === 'succeeded' && result.replyMatched) {
        if (receiving) await verifyInputPreview(window,result.runId,orders);
        if (fixture) await verifyInputPreview(window, result.runId, fixture);
        runs.push({ runId: result.runId, state: 'succeeded', replyMatched: true, ...((receiving || switches !== undefined) && {deploymentId: target}) });
        continue;
      }
    }
    throw dialogueError(result);
  }
  return { deploymentId: selected, runs, submittedRuns: submissions.count(),
    ...(drill?.witness && {stopWitnessed:true}),
    ...(fixture && { inputPreviewSha256: fixture.sha256 }), ...(handoff && { inputPreviewSha256: orders.sha256 }) };
}

// Runs in the packaged renderer. Watch the entire second turn, including
// transient output that may have been cleared by the time the Run fails.
export async function observeModelRefusal(form: HTMLFormElement, known: Set<string>, prompt:string, marker:string) {
  let exposed = false;
  const inspect = (records: MutationRecord[]) => {
    if (document.body.textContent?.includes(marker) || records.some(r => r.oldValue?.includes(marker)
      || Array.from(r.addedNodes).some(node=>node.textContent?.includes(marker)))) exposed = true;
  };
  const observer = new MutationObserver(inspect);
  observer.observe(document.body,{subtree:true,childList:true,characterData:true,characterDataOldValue:true});
  let runId:string|undefined;
  try {
    form.requestSubmit();
    const end = performance.now()+120000;
    while (performance.now()<end) {
      const section = document.querySelector<HTMLElement>('.workbench-run[data-run-id]');
      const id = section?.dataset.runId;
      if (section && id && !known.has(id)) {
        if (runId && runId!==id) throw new Error('MODEL_TURN_CHANGED');
        runId = id;
        const state = section.dataset.runState;
        if (state==='succeeded' || state==='cancelled' || exposed || section.querySelector('.workbench-reply')) {
          return {status:'unexpected_result',runId,runState:state};
        }
        const notice = section.querySelector('[aria-label="运行诊断与恢复"] p');
        if (state==='failed' && section.dataset.runReadState==='loaded'
          && section.querySelector('.workbench-turn p')?.textContent===prompt && notice?.checkVisibility()
          && notice.textContent?.includes('模型、提供方与部署配置不符，已拦截回复')) {
          inspect(observer.takeRecords());
          return {status:exposed?'unexpected_result':'model_refused',runId,runState:state};
        }
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    return {status:'timeout',runId};
  } finally { observer.disconnect(); }
}

async function verifyNoOutput(window: BrowserWindow, runId: string, state: 'failed'|'succeeded'|'cancelled') {
  const observed = await window.webContents.executeJavaScript(`(async () => {
    const deadline = performance.now()+95000;
    while (performance.now()<deadline) {
      const detail = document.querySelector('[data-run-id="${runId}"][data-run-read-state="loaded"]');
      const current = detail?.dataset.runState;
      if (['failed','succeeded','cancelled'].includes(current) && current!=='${state}') return false;
      const panel = detail?.querySelector('.workbench-artifacts[aria-label="运行产物"]');
      if (panel?.querySelector('li,[role="alert"]')) return false;
      if (current==='${state}' && panel?.checkVisibility() && panel.textContent.includes('当前没有已发布的产物。')) {
        return {runId:detail.dataset.runId,state:current};
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    return false;
  })()`);
  if (observed?.runId!==runId || observed.state!==state) throw new SmokeFailure('HARNESS_DENIAL_NOT_VERIFIED');
  return observed;
}

// Use the installed renderer and the native Save dialog. The acceptance
// driver chooses a fresh path and independently hashes the file on disk.
async function saveRestoredArtifact(window: BrowserWindow, runId: string, fixture: TextFixture) {
  window.show();
  const saved = await window.webContents.executeJavaScript(`(async () => {
    const detail = document.querySelector('[data-run-id="${runId}"][data-run-state="succeeded"]');
    const deadline = performance.now() + 120000;
    let clicked = false;
    while (detail?.isConnected && detail.dataset.runId === '${runId}' && performance.now() < deadline) {
      const rows = detail.querySelectorAll('.workbench-artifacts[aria-label="运行产物"] > ul > li');
      if (rows.length > 1) return false;
      const row = rows[0];
      if (row) {
        if (row.querySelector('strong bdi')?.textContent !== ${JSON.stringify(fixture.name)}
          || row.querySelector('code')?.textContent !== ${JSON.stringify(fixture.sha256)}
          || !row.textContent.includes('${runId}')) return false;
        const button = row.querySelector('button[aria-label="保存文件 · ${fixture.name}"][aria-disabled="false"]');
        if (!clicked && button?.checkVisibility()) { clicked = true; button.click(); }
        if (clicked && row.querySelector('[role="status"]')?.textContent.includes('文件已通过校验并保存')) return true;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  })()`, true);
  if (!saved) throw new SmokeFailure('HARNESS_SAVE_OUTPUT_FAILED');
}

async function pickInput(window: BrowserWindow, fixture: InputFixture) {
  window.show();
  const picked = await window.webContents.executeJavaScript(`(async () => {
    const ready = performance.now() + 15000;
    while (performance.now() < ready) {
      const button = document.querySelector('.workbench-files .command-actions button:enabled');
      if (button?.textContent === '添加文件') {
        button.click();
        const deadline = performance.now() + 120000;
        while (performance.now() < deadline) {
          const names = document.querySelectorAll('.workbench-files li bdi');
          if (names.length) return names.length === 1 && names[0].textContent === ${JSON.stringify(fixture.name)};
          if (document.querySelector('.workbench-files [role=alert]')) return false;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        return false;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  })()`, true);
  if (!picked) throw new SmokeFailure('HARNESS_FILE_SELECTION_FAILED');
}

async function verifyInputPreview(window: BrowserWindow, runId: string, fixture: InputFixture, state: 'succeeded'|'failed'='succeeded') {
  const content = await window.webContents.executeJavaScript(`(async () => {
    const detail = document.querySelector('[data-run-state="${state}"][data-run-id="${runId}"]');
    const summary = Array.from(detail?.querySelectorAll('summary') ?? []).find(s => s.textContent === '查看输入附件');
    if (!summary) return;
    const panel = summary.closest('details');
    if (!panel.open) summary.click();
    let requested = false;
    const deadline = performance.now() + 20000;
    while (detail.isConnected && detail.dataset.runId === '${runId}' && performance.now() < deadline) {
      const rows = panel.querySelectorAll('li');
      if (rows.length === 1) {
        const row = rows[0];
        if (row.querySelector('strong bdi')?.textContent !== ${JSON.stringify(fixture.name)}
          || row.querySelector('code')?.textContent !== ${JSON.stringify(fixture.sha256)}) return;
        const button = Array.from(row.querySelectorAll('button:enabled')).find(b => b.textContent === '预览');
        if (button && !requested) { requested = true; button.click(); }
        const preview = row.querySelector('pre');
        if (requested && preview) return preview.textContent;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  })()`, true);
  if (typeof content !== 'string' || createHash('sha256').update(content).digest('hex') !== fixture.sha256) {
    throw new SmokeFailure('HARNESS_INPUT_PREVIEW_MISMATCH');
  }
}

// This drill only transfers the repository's public order fixture. Leave
// the last submit to the normal turn loop, with the exact displayed draft.
const orders = {name:'orders.txt',sha256:'0fac033f71991e63a140b44ac84aeb7d8d10a730053dd55cc0d5fff814088a97',restore:false};
const handoffSummary = '读取 orders.txt，按地区汇总 paid 金额，仅回复 East 和 West 的总额。';

async function reserveHandoff(window: BrowserWindow, id:string, target:string, prompt:string) {
  const result = await window.webContents.executeJavaScript(`(async () => {
    const find = (scope,label) => Array.from(scope?.querySelectorAll('button:enabled') ?? []).find(b => b.textContent===label);
    const wait = async read => {
      const end = performance.now()+15000;
      while (performance.now()<end) {
        const value=read();
        if (value) return value;
        await new Promise(resolve=>setTimeout(resolve,80));
      }
    };
    const source = document.querySelector('[data-run-state="failed"][data-run-id="${id}"]');
    const open = await wait(()=>find(source,'选择交接目标'));
    if (!open || source.querySelector('.workbench-turn p')?.textContent !== ${JSON.stringify(prompt)}) return 'refusal';
    open.click();
    const form = await wait(()=>document.querySelector('.branch-create'));
    if (!form || form.querySelector('bdi')?.textContent !== '${id}') return 'source';
    const choice=form.querySelector('select');
    if (!choice || !Array.from(choice.options).some(o=>o.value==='${target}' && !o.disabled)) return 'target';
    if (choice.value!=='${target}') {
      choice.value='${target}';
      choice.dispatchEvent(new Event('change',{bubbles:true}));
    }
    const boxes=await wait(()=>{
      const inputs=form.querySelectorAll('input[type=checkbox]');
      return inputs.length===2 && !inputs[1].disabled && inputs;
    });
    if (!boxes || boxes[0].checked || boxes[1].checked ||
        boxes[1].closest('label')?.querySelector('bdi')?.textContent !== 'orders.txt') return 'input';
    boxes[0].click();
    boxes[1].click();
    const area=form.querySelector('textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(area,${JSON.stringify(handoffSummary)});
    area.dispatchEvent(new Event('input',{bubbles:true}));
    const reserve=await wait(()=>find(form,'预留并打开交接'));
    if (!reserve || choice.value!=='${target}' || !boxes[0].checked || !boxes[1].checked ||
        area.value!==${JSON.stringify(handoffSummary)} || !form.isConnected) return 'preview';
    reserve.click();
    const ready=await wait(()=>document.querySelector('#harness-deployment')?.value==='${target}'
      && document.querySelector('.session-branches')?.textContent.includes('${id}')
      && document.querySelector('.command-form input[type=checkbox]:checked')
      && document.querySelector('#harness-submit:enabled'));
    return ready ? 'ready' : 'reservation';
  })()`,true);
  if (result!=='ready') throw new SmokeFailure('HARNESS_HANDOFF_FAILED: '+result);
}


type DialogueResult = { status: string; runId?: string; runState?: string; replyMatched?: boolean };

function dialogueError(result: DialogueResult): Error {
  const status = ['form_unavailable', 'succeeded', 'failed', 'cancelled', 'status_unavailable', 'unexpected_result',
    'submission_unconfirmed', 'history_item_missing', 'timeout'].includes(result.status) ? result.status : 'invalid_response';
  const runId = result.runId && uuid.test(result.runId) ? result.runId : 'unavailable';
  const runState = HARNESS_RUN_STATES.find(state => state === result.runState) ?? 'unavailable';
  const replyMatched = typeof result.replyMatched === 'boolean' ? String(result.replyMatched) : 'unavailable';
  return new SmokeFailure(`HARNESS_DIALOGUE_SMOKE_FAILED: status=${status}; runId=${runId}; runState=${runState}; replyMatched=${replyMatched}`);
}

// Leave submission disarmed. The server-side 422 is checked independently
// against the same session, once with and once without a client requirement.
async function checkMissingApproval(window: BrowserWindow, deploymentId: string, prompt: string, mandatory: boolean) {
  const blocked = await window.webContents.executeJavaScript(`(async () => {
    const draft = document.querySelector('#harness-input:enabled');
    const submit = document.querySelector('#harness-submit');
    const settings = document.querySelector('#command-settings');
    const link = [...document.querySelectorAll('.command-form button')].find(b=>b.textContent==='任务能力与额度');
    if (!draft || draft.value || !submit || !settings || !link) return false;
    const prompt = ${JSON.stringify(prompt)};
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(draft,prompt);
    draft.dispatchEvent(new Event('input',{bubbles:true}));
    link.click();
    const end = performance.now() + 12000;
    let selected = false;
    while (performance.now() < end) {
      if (document.querySelector('#harness-deployment')?.value !== ${JSON.stringify(deploymentId)}
        || !draft.isConnected || draft.value !== prompt || !submit.isConnected) return false;
      const checks = settings.querySelector('.runtime-checks:enabled');
      const label = checks && [...checks.querySelectorAll('label')].find(l=>l.textContent==='工具审批');
      const box = label?.querySelector('input[type=checkbox]');
      if (box && (selected || settings === document.activeElement) && label.checkVisibility()
        && checks.querySelector('.runtime-release summary bdi')?.textContent.startsWith('hermes ')) {
        if (!${mandatory} && !selected && !box.checked && !box.disabled && !submit.disabled) {
          box.click();
          selected = true;
        } else if ((${mandatory} || selected) && box.checked && box.disabled === ${mandatory} && submit.disabled) {
          const warning = checks.querySelector('[role="alert"]');
          const status = draft.form.querySelector('.workbench-files [role="status"]');
          return warning?.checkVisibility() && warning.textContent.includes('无法下发，未满足「工具审批」')
            && status?.checkVisibility() && status.textContent.includes('未满足「工具审批」');
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  })()`, true);
  if (!blocked) throw new SmokeFailure('HARNESS_APPROVAL_REQUIREMENT_NOT_OBSERVED');
}

export async function openHistory(window: BrowserWindow, deploymentId: string): Promise<void> {
  const loaded = await window.webContents.executeJavaScript(`(async () => {
    const deployment = ${JSON.stringify(deploymentId)};
    const deadline = performance.now() + 10000;
    let requested = false;
    while (performance.now() < deadline) {
      const select = document.querySelector('#harness-deployment');
      // A single target is selected automatically while the previous file
      // scope is released. Wait for that change without sending it twice.
      if (select && !select.disabled) {
        if (select.value === deployment) {
          if (document.querySelector('[data-history-state="error"]')) return false;
          if (document.querySelector('[data-history-state="loaded"]')) return true;
        } else if (!requested) {
          requested = true;
          Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, deployment);
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  })()`, true);
  if (!loaded) throw new SmokeFailure('HARNESS_HISTORY_SMOKE_FAILED');
}

function approvalOutput(tag:string) {
  const content = 'output-' + tag + '\n';
  const mediaType = tag.startsWith('APPROVAL-hermes-') ? 'text/plain' : 'application/octet-stream';
  return { name:'result.txt',mediaType,size:Buffer.byteLength(content),sha256:createHash('sha256').update(content).digest('hex') };
}

// Read only. Neither approval button may be clicked by a recovery probe.
async function readPendingApproval(window: BrowserWindow, runId: string, tag: string) {
  const item = await window.webContents.executeJavaScript(`(async () => {
    const timeout = performance.now() + 30000;
    while (performance.now() < timeout) {
      const detail = document.querySelector('[data-run-id="${runId}"][data-run-read-state="loaded"][data-run-state="waiting_approval"]');
      const cards = document.querySelectorAll('.tool-approvals article[data-task-run="${runId}"][data-pending-state="waiting_approval"]');
      const card = cards[0];
      if (detail && cards.length === 1 && card.checkVisibility() && Number(card.dataset.deadline) > Date.now()) {
        const actions = Array.from(card.querySelectorAll('button:enabled')).filter(b => b.checkVisibility()).map(b => b.textContent);
        if (actions.includes('仅允许本次写入') && actions.includes('拒绝') && card.textContent.includes('result.txt')) {
          return { attemptId: card.dataset.attempt, deadline: Number(card.dataset.deadline),
            digest: card.textContent.match(/参数 SHA-256 ([a-f0-9]{64})/u)?.[1] };
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  })()`) as { attemptId: string; deadline: number; digest?: string } | undefined;
  if (!item || !uuid.test(item.attemptId) || !Number.isSafeInteger(item.deadline)) throw new SmokeFailure('HARNESS_APPROVAL_NOT_RESTORED');
  const file = approvalOutput(tag);
  const digest = createHash('sha256').update(JSON.stringify([item.attemptId,file.name,file.mediaType,file.size,file.sha256])).digest('hex');
  if (item.digest !== digest) throw new SmokeFailure('HARNESS_APPROVAL_DIGEST_MISMATCH');
  return { runId, attemptId: item.attemptId, deadline: item.deadline, digest, digestMatched: true, actionsVisible: true };
}

async function observeApprovalDeadline(window: BrowserWindow, pending: Awaited<ReturnType<typeof readPendingApproval>>,
  revoked: boolean) {
  const seen = await window.webContents.executeJavaScript(`(async () => {
    const selector = '.tool-approvals article[data-task-run="${pending.runId}"][data-attempt="${pending.attemptId}"]';
    const deadline = ${pending.deadline};
    while (Date.now() < deadline + 12000) {
      const cards = document.querySelectorAll(selector);
      if (${revoked} && cards.length) return false;
      if (Date.now() >= deadline + 3000) {
        if (${revoked}) return !!document.querySelector('.tool-approvals')?.checkVisibility();
        const card = cards[0];
        if (cards.length === 1 && card.checkVisibility() && Number(card.dataset.deadline) === deadline
          && !card.dataset.pendingState && card.textContent.includes('参数 SHA-256 ${pending.digest}')
          && ['已过期','请求已失效'].includes(card.querySelector('strong')?.textContent)
          && ![...card.querySelectorAll('button')].some(b => ['拒绝','仅允许本次写入'].includes(b.textContent))) return true;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  })()`);
  if (!seen) throw new SmokeFailure('HARNESS_APPROVAL_DEADLINE_NOT_OBSERVED');
}

// Cancellation is a separate UI action. The original submit gesture can
// expire long before the native writer is running.
async function cancelRunningTurn(window: BrowserWindow, runId: string, prompt: string, expectLeaseNotice: boolean,
  expectedState: 'running' | 'waiting_approval' = 'running') {
  const status = await window.webContents.executeJavaScript(`(async () => {
    const selector = '.workbench-run[data-run-id="${runId}"]';
    const run = document.querySelector(selector);
    const stop = run?.querySelector('#harness-stop:enabled');
    if (!stop || run.dataset.runState !== '${expectedState}'
      || run.querySelector('.workbench-turn p')?.textContent !== ${JSON.stringify(prompt)}) return 'changed';
    stop.click();
    const end = performance.now() + 45000;
    while (performance.now() < end) {
      const current = document.querySelector(selector);
      if (current?.dataset.runState === 'cancelled' && !current.querySelector('#harness-stop, .workbench-reply')
        && current.textContent.includes('已取消')
        && current.textContent.includes('Hermes 可能需要等待') === ${expectLeaseNotice}
        && (!${expectLeaseNotice} || current.textContent.includes('无需重发'))) return 'confirmed';
      if (current?.querySelector('.workbench-notice [role="alert"]')) return 'rejected';
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return 'timeout';
  })()`, true);
  if (status !== 'confirmed') throw new SmokeFailure('HARNESS_CANCEL_FAILED: ' + status);
}

// Only a fresh operator confirmation for this synthetic request can click a
// decision. No environment variable or preset answer constitutes consent.
async function observeDecision(window: BrowserWindow, pending: Awaited<ReturnType<typeof readPendingApproval>>,
  choice: 'allow' | 'deny', revoked: boolean) {
  if (!process.stdin.isTTY) throw new SmokeFailure('HARNESS_DRILL_TERMINAL_REQUIRED');
  const allow = choice === 'allow';
  const challenge = choice + ' ' + pending.runId + ' ' + pending.attemptId;
  const terminal = createInterface({input:process.stdin, terminal:false});
  try {
    process.stdout.write('HARNIQO_DRILL_CONFIRM=' + challenge + '\n');
    const answer = await terminal.question('', {signal:AbortSignal.timeout(Math.max(1,pending.deadline-Date.now()))});
    if (answer !== challenge) throw new SmokeFailure('HARNESS_DRILL_NOT_CONFIRMED');
  } finally {
    terminal.close();
  }
  const seen = await window.webContents.executeJavaScript(`(async () => {
    const selector = '.tool-approvals article[data-task-run="${pending.runId}"][data-attempt="${pending.attemptId}"]';
    const cards = document.querySelectorAll(selector);
    const current = cards[0];
    if (cards.length !== 1 || current?.dataset.pendingState !== 'waiting_approval'
      || Number(current.dataset.deadline) !== ${pending.deadline} || Date.now() >= ${pending.deadline}
      || !current.textContent.includes('参数 SHA-256 ${pending.digest}')) return false;
    const buttons = [...current.querySelectorAll('button:enabled')].filter(b =>
      b.checkVisibility() && b.textContent === ${JSON.stringify(allow ? '仅允许本次写入' : '拒绝')});
    if (buttons.length !== 1) return false;
    buttons[0].click();
    const end = Math.min(Date.now() + 60000, ${pending.deadline} + 10000);
    while (Date.now() < end) {
      const card = document.querySelector(selector);
      if (${revoked}) {
        const inbox = document.querySelector('.tool-approvals');
        const notice = inbox?.querySelector('[role="status"]');
        if (!card && notice?.checkVisibility() && notice.textContent.includes('当前账号无权审批')
          && !inbox.querySelector('article button:enabled')) return true;
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }
      const status = card?.querySelector('strong')?.textContent;
      if (card && Number(card.dataset.deadline) === ${pending.deadline} && !card.querySelector('button:enabled')
        && status === ${JSON.stringify((allow ? '允许一次' : '已拒绝') + ' · 执行端已接收决定')}) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  })()`, true);
  if (!seen) throw new SmokeFailure(revoked ? 'HARNESS_APPROVAL_REVOCATION_NOT_OBSERVED' : 'HARNESS_APPROVAL_DECISION_NOT_RECEIVED');
}

async function interruptApprovalRead(window: BrowserWindow, runId: string): Promise<void> {
  const api = smokeSession;
  if (!api) throw new SmokeFailure('HARNESS_APPROVAL_SESSION_MISSING');
  // An active Run already has a reader. Re-selecting it need not fetch another
  // snapshot. Interrupt the inbox poll itself and check the stale actions disappear.
  const inbox = (request: { url: string; method: string }) =>
    request.method === 'GET' && new URL(request.url).pathname === '/v1/workbench/approvals';
  let interrupted = false;
  try {
    api.webRequest.onErrorOccurred(request => { if (inbox(request)) interrupted = true; });
    api.webRequest.onBeforeRequest((request, done) => done({ cancel: inbox(request) }));
    const observed = await window.webContents.executeJavaScript(`(async () => {
      const timeout = performance.now() + 10000;
      while (performance.now() < timeout) {
        const section = document.querySelector('.tool-approvals');
        if (section?.querySelector('[role="alert"]')?.checkVisibility()
          && !section.querySelector('article[data-task-run="${runId}"] button:enabled')) return true;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return false;
    })()`);
    if (!interrupted || !observed) throw new SmokeFailure('HARNESS_APPROVAL_READ_FAILURE_NOT_OBSERVED');
  } finally {
    api.webRequest.onBeforeRequest(null);
    api.webRequest.onErrorOccurred(null);
  }
}

async function interruptHistoryRead(window: BrowserWindow, runId: string): Promise<void> {
  const api = smokeSession;
  if (!api) throw new SmokeFailure('HARNESS_HISTORY_SMOKE_FAILED');
  // Session network emulation alone may leave main-process fetches connected.
  // Interrupt only the selected snapshot, and require a Chromium request error.
  const snapshot = (url: string, method: string) => {
    const request = new URL(url);
    return method === 'GET' && request.pathname.endsWith('/runs/' + runId)
      && request.searchParams.get('include_output') === 'true';
  };
  let interrupted = false;
  try {
    api.webRequest.onErrorOccurred(details => {
      if (snapshot(details.url, details.method)) interrupted = true;
    });
    api.webRequest.onBeforeRequest((details, done) => done({cancel: snapshot(details.url, details.method)}));
    api.enableNetworkEmulation({ offline: true });
    // Keep the actual API partition offline until the detail UI reports a failed read.
    // The renderer and identity partition remain reachable.
    const observed = await window.webContents.executeJavaScript(`(async () => {
      const row = document.querySelector('button[data-history-run-id="${runId}"]');
      if (!row || row.disabled) return false;
      row.click();
      const deadline = performance.now() + 12000;
      while (performance.now() < deadline) {
        if (document.querySelector('[data-run-id="${runId}"][data-run-read-state="reconnecting"]')) return true;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return false;
    })()`, true);
    if (!observed || !interrupted) throw new SmokeFailure('HARNESS_HISTORY_OFFLINE_STATE_NOT_OBSERVED');
  } finally {
    api.webRequest.onBeforeRequest(null);
    api.webRequest.onErrorOccurred(null);
    api.disableNetworkEmulation();
  }
}

export async function inspectTimeline(window: BrowserWindow, runId: string) {
  if (!uuid.test(runId)) throw new SmokeFailure('HARNESS_TIMELINE_MISMATCH');
  const result = await window.webContents.executeJavaScript(`(async () => {
    const timeline = document.querySelector('[data-run-id="${runId}"] .run-timeline');
    timeline?.querySelector('summary')?.click();
    const deadline = performance.now() + 15000;
    let pages = 0, events = 0, previous = 0;
    while (timeline && performance.now() < deadline) {
      if (timeline.querySelector('[role=alert]')) return;
      const rows = [...timeline.querySelectorAll('.run-events > li > strong')].map(el=>Number(el.textContent.slice(1)));
      if (!rows.length || rows[0] === previous) {
        await new Promise(resolve=>setTimeout(resolve,50));
        continue;
      }
      if (!Number.isSafeInteger(rows[0]) || rows[0] < 1 || rows.some((n,i)=>n !== rows[0]+i)
        || (previous && rows.at(-1) !== previous-1)) return;
      pages++;
      events += rows.length;
      previous = rows[0];
      const older = [...timeline.querySelectorAll('button:enabled')].find(b=>b.textContent==='较早事件');
      if (!older) return previous === 1 && pages > 1 ? {pages,events} : undefined;
      older.click();
    }
  })()`,true) as {pages:number;events:number} | undefined;
  if (!result) throw new SmokeFailure('HARNESS_TIMELINE_MISMATCH');
  return result;
}

async function readHistoryRun(window: BrowserWindow, runId: string, expected: string, select = true, requireRunning = false) {
  const result = await window.webContents.executeJavaScript(`(async () => {
    const row = document.querySelector('button[data-history-run-id="${runId}"]');
    if (!row) return { status: 'history_item_missing' };
    if (${select}) row.click();
    const deadline = performance.now() + 95000;
    let runState;
    let sawRunning = false;
    while (performance.now() < deadline) {
      const detail = document.querySelector('[data-run-state][data-run-id="${runId}"]');
      if (detail) {
        runState = detail.dataset.runState;
        if (runState === 'running') sawRunning = true;
        if (runState === 'succeeded') {
          if (${requireRunning} && !sawRunning) return {status:'missed_running',runState};
          return { status: runState, runState, replyMatched: detail.querySelector('.workbench-reply p')?.textContent === ${JSON.stringify(expected)} };
        }
        if (runState === 'failed' || runState === 'cancelled') return { status: runState, runState };
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { status: 'timeout', runState };
  })()`, true) as DialogueResult;
  if (result.status !== 'succeeded' || !result.replyMatched) throw dialogueError({ ...result, runId });
  const label = process.env['HARNIQO_SMOKE_HARNESS_RESTORE_USAGE_MODEL'];
  if (label !== undefined) await checkRestoredUsage(window, runId, label);
  return { runId, state: 'succeeded', replyMatched: true };
}

async function checkRestoredUsage(window: BrowserWindow, runId: string, label: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(label)) throw new SmokeFailure('HARNESS_SMOKE_CONFIGURATION_INVALID');
  const matched = await window.webContents.executeJavaScript(`(async () => {
    const usage = document.querySelector('[data-run-id="${runId}"] details.run-usage');
    if (!usage) return false;
    if (!usage.open) usage.querySelector('summary').click();
    const deadline = performance.now() + 12000;
    while (usage.isConnected && performance.now() < deadline) {
      const rows = [...usage.querySelectorAll('.run-usage-records > li > dl')];
      for (const row of rows) {
        const field = name => [...row.querySelectorAll('dt')].find(dt => dt.textContent === name)?.nextElementSibling;
        const reported = field('上报模型');
        if (!reported) continue;
        return reported.querySelector('bdi')?.textContent === ${JSON.stringify(label)}
          && /^[1-9][0-9,]*$/.test(field('总 tokens')?.textContent ?? '');
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  })()`, true);
  if (!matched) throw new SmokeFailure('HARNESS_RESTORED_USAGE_MISMATCH');
}

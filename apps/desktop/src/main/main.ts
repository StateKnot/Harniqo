import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, protocol, safeStorage, session, shell } from 'electron';
import { desktopUpdater, pendingUpdate } from './updates';
import type { UpdatePolicy } from './update-format';
import { TrialBillingConflict } from '@harniqo/client/experiment-ledger';
import { readAuditFolder, readLocalReport } from '@harniqo/client/experiment-reader';
import { CHECK_UPDATES_CHANNEL, ENVIRONMENTS_CHANNEL, READ_LOCAL_REPORT_CHANNEL } from '../shared/interface';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { discoverPlatform, DiscoveryError } from '@harniqo/client';
import {
  LIST_PREPARATION_MEMBERS_CHANNEL, LIST_DEPLOYMENT_PREPARATIONS_CHANNEL, READ_DEPLOYMENT_PREPARATION_CHANNEL,
  START_DEPLOYMENT_PREPARATION_CHANNEL, CHANGE_DEPLOYMENT_PREPARATION_CHANNEL,
  RUN_DIAGNOSTIC_CHANNEL, EXPERIMENT_CHANNEL, DATASET_CHANNEL, COMPARISON_CHANNEL, EXPORT_TASK_CHANNEL, DISPOSITION_CHANNEL, RETENTION_CHANNEL, READ_TEAM_CHANNEL, READ_AUDIT_CHANNEL, CHANGE_TEAM_CHANNEL, USAGE_LIMITS_CHANNEL, READ_PROJECT_RUN_BUDGET_CHANNEL,
  LIST_CONFIGURATION_HISTORY_CHANNEL, REQUEST_MODEL_CHECK_CHANNEL, RETIRE_CONFIGURATION_OPTION_CHANNEL, MODEL_SECRET_CHANNEL,
  READ_DEPLOYMENT_CONFIGURATION_CHANNEL, LIST_DEPLOYMENT_CONFIGURATION_OPTIONS_CHANNEL, SAVE_DEPLOYMENT_DRAFT_CHANNEL, PUBLISH_DEPLOYMENT_REVISION_CHANNEL,
  LIST_MANAGEMENT_PROJECTS_CHANNEL, CREATE_PROJECT_DEPLOYMENT_CHANNEL, MCP_SECRET_CHANNEL, LIST_MCP_INSTALLATIONS_CHANNEL, LIST_PROJECT_DEPLOYMENTS_CHANNEL, DEPLOYMENT_ROLLOUT_CHANNEL, READ_DEPLOYMENT_LIFECYCLE_CHANNEL, READ_DEPLOYMENT_ADMISSION_CHANNEL, SET_DEPLOYMENT_ADMISSION_CHANNEL, READ_HARNESS_RUN_EVENTS_CHANNEL, READ_HARNESS_RUN_USAGE_CHANNEL, FOLLOW_HARNESS_RUN_CHANNEL, UNFOLLOW_HARNESS_RUN_CHANNEL, LIST_WORKBENCH_PROJECTS_CHANNEL, SELECT_WORKBENCH_PROJECT_CHANNEL, LIST_HARNESS_DEPLOYMENTS_CHANNEL, LIST_RUNTIME_RELEASES_CHANNEL, READ_SESSION_CAPABILITIES_CHANNEL, CHANGE_MCP_AUTHORIZATION_CHANNEL, LIST_TASKS_CHANNEL, MARK_TASK_READ_CHANNEL, LIST_QUESTIONS_CHANNEL, ANSWER_QUESTION_CHANNEL, LIST_APPROVALS_CHANNEL, RESPOND_APPROVAL_CHANNEL, LIST_SESSION_BRANCHES_CHANNEL, READ_SESSION_BRANCH_CHANNEL, READ_BRANCH_INPUTS_CHANNEL, CREATE_SESSION_BRANCH_CHANNEL, LIST_HARNESS_RUNS_CHANNEL, PLATFORM_PROBE_CHANNEL, READ_HARNESS_RUN_CHANNEL, RUNTIME_INFO_CHANNEL,
  RECOVER_HARNESS_SUBMISSION_CHANNEL, READ_HARNESS_UPLOAD_CHANNEL, EDIT_HARNESS_UPLOAD_CHANNEL, SELECT_HARNESS_FILES_CHANNEL, REMOVE_HARNESS_FILE_CHANNEL, CLEAR_HARNESS_FILES_CHANNEL,
  LIST_HARNESS_INPUTS_CHANNEL, LIST_HARNESS_ARTIFACTS_CHANNEL, PREVIEW_HARNESS_ARTIFACT_CHANNEL, SAVE_HARNESS_ARTIFACT_CHANNEL, SIGN_IN_CHANNEL, SIGN_OUT_CHANNEL, LOGIN_CHANGED_CHANNEL, TASK_NOTICE_CHANNEL, START_HARNESS_RUN_CHANNEL, RERUN_HARNESS_RUN_CHANNEL, STOP_HARNESS_RUN_CHANNEL,
} from '../shared/interface';
import type { BuildInfo, MainRuntimeInfo, PlatformProbe, SignInResult } from '../shared/interface';
import { EnvironmentStore, type ActiveEnvironment } from './environments';
import { credentialBinding, CredentialStore, DesktopLogin } from './login-session';
import { signIn } from './oidc';
import type { LoginMetadata } from './oidc';
import { APP_URL, SmokeFailure, smokeErrorCode, CONTENT_SECURITY_POLICY, assertDesktopRequest, resolveAssetPath } from './policy';
import { electronUploadInit, suggestedDownload } from './files';
import { createPreviewer } from './preview';
import { inspectNativeWindow, bindSmokeSession, inputDrill, nativeSmokeTimeout, observeReportSelection } from './smoke';
import { DesktopWorkbench, httpsApiOrigin } from './workbench';

const smoke = process.env['HARNIQO_SMOKE'] === '1';
app.setName('Harniqo');
// MSIX already supplies the registered package family and application ID.
if (process.platform === 'win32' && !process.windowsStore) app.setAppUserModelId('org.harniqo.desktop');
app.enableSandbox();
protocol.registerSchemesAsPrivileged([{ scheme: 'harniqo', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

if (smoke) {
  const profile = process.env['HARNIQO_SMOKE_PROFILE'];
  if (!profile || !path.isAbsolute(profile)) throw new Error('PRIVATE_SMOKE_PROFILE_REQUIRED');
  const stat = lstatSync(profile);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(profile) !== profile || (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) throw new Error('PRIVATE_SMOKE_PROFILE_REQUIRED');
  app.setPath('userData', profile);
  app.setPath('sessionData', path.join(profile, 'session'));
}

let window: BrowserWindow | null = null;
let runtime: MainRuntimeInfo;
let platformProbe: AbortController | undefined;
let verifiedPlatform: { origin: string; metadata: LoginMetadata; requiresIdentityConfirmation: boolean } | undefined;
let login: AbortController | undefined;
let workbench: DesktopWorkbench | undefined;
let activeLogin: DesktopLogin | undefined;
let activeEnvironment: ActiveEnvironment | undefined;
let signingOut = false;
let smokeFinished = false;
const smokeTimer = smoke ? setTimeout(() => finishSmoke(new SmokeFailure('NATIVE_SMOKE_TIMEOUT')), nativeSmokeTimeout(process.env)) : undefined;

function finishSmoke(error?: Error, receipt?: object): void {
  if (smokeFinished) return;
  smokeFinished = true;
  if (smokeTimer) clearTimeout(smokeTimer);
  process.stdout.write(`HARNIQO_SMOKE_RESULT=${JSON.stringify(error ? { schemaVersion: 1, status: 'failed', error: smokeErrorCode(error) } : receipt)}\n`, () => app.exit(error ? 1 : 0));
}

async function configureAssets(): Promise<void> {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    process.platform === 'darwin' ? { role: 'appMenu' } : { label: '文件', submenu: [{ role: 'quit' }] },
    { role: 'editMenu' },
    { label: '显示', submenu: [
      { role: 'zoomIn', label: '放大' },
      { role: 'zoomOut', label: '缩小' },
      { role: 'resetZoom', label: '恢复原始大小' },
    ] },
    { role: 'windowMenu' },
  ]));
  const root = path.join(app.getAppPath(), 'dist');
  const {updatePolicy, ...build} = JSON.parse(await readFile(path.join(root, 'build-info.json'), 'utf8')) as BuildInfo & {updatePolicy?: UpdatePolicy};
  if (build.appId !== 'org.harniqo.desktop' || build.appName !== 'Harniqo' || build.version !== app.getVersion() || !/^[a-f0-9]{40}$/.test(build.sourceCommit) || typeof build.sourceDirty !== 'boolean' || !/^[a-f0-9]{64}$/.test(build.sourceInputHash)) throw new Error('INVALID_BUILD_IDENTITY');
  const deb = app.isPackaged && process.platform === 'linux' && process.execPath === '/opt/harniqo-desktop/Harniqo';
  runtime = Object.freeze({ ...build, ...(updatePolicy && { updateChannel: updatePolicy.channel }), ...(deb && { packageFormat: 'deb' as const }), appVersion: app.getVersion(), isPackaged: app.isPackaged, platform: process.platform, arch: process.arch, electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node });
  const manifest = JSON.parse(await readFile(path.join(root, 'renderer-manifest.json'), 'utf8')) as Record<string, { sha256: string; size: number; contentType: string }>;
  // The decoder is served only in its own session, never in the logged-in window.
  const assets = new Set(Object.keys(manifest).filter(key => key !== '/preview.js'));
  if (!assets.has('/index.html') || [...assets].some((key) => resolveAssetPath(`harniqo://app${key}`, 'GET', assets) !== key)) throw new Error('INVALID_ASSET_MANIFEST');
  await protocol.handle('harniqo', async (request) => {
    const key = resolveAssetPath(request.url, request.method, assets);
    if (!key) return new Response(null, { status: 404 });
    const record = manifest[key]!;
    try {
      const content = await readFile(path.join(root, 'renderer', key.slice(1)));
      if (content.length !== record.size || createHash('sha256').update(content).digest('hex') !== record.sha256) return new Response(null, { status: 500 });
      return new Response(Uint8Array.from(content), { headers: { 'Content-Type': record.contentType, 'Content-Security-Policy': CONTENT_SECURITY_POLICY, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } });
    } catch {
      return new Response(null, { status: 500 });
    }
  });
  const desktopSession = session.defaultSession;
  desktopSession.setPermissionCheckHandler(() => false);
  desktopSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  desktopSession.setDevicePermissionHandler(() => false);
  desktopSession.on('will-download', (event) => event.preventDefault());
  desktopSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: resolveAssetPath(details.url, details.method, assets) === undefined }));
  const checkUpdates = updatePolicy && desktopUpdater({
    runtime, userData:app.getPath('userData'), request:fetch,
    progress: fraction => window?.setProgressBar(fraction),
    confirm: async (step, version, size) => {
      const owner = window;
      if (!owner || owner.isDestroyed()) return false;
      const download = step === 'download';
      const {response} = await dialog.showMessageBox(owner, {
        type:'question', title:'Harniqo 更新', defaultId:1, cancelId:1,
        buttons:download ? ['下载更新','取消'] : ['打开安装器并退出','稍后安装'],
        message: (download ? '发现新版本 ' : '安装包已校验，准备安装 ') + version,
        detail: download ? '安装包大小约 ' + Math.ceil(size / 1048576) + ' MB，下载完成后会再次确认。'
          : '请先保存未发送的内容。退出客户端后，云端任务继续运行。取消安装后可重新检查更新。'
      });
      return response === 0 && owner === window && !owner.isDestroyed();
    },
    launch: async file => {
      if (!window || window.isDestroyed()) return 'closed';
      const result = await shell.openPath(file);
      if (!result) setImmediate(() => app.quit());
      return result;
    },
  }, updatePolicy);
  ipcMain.handle(CHECK_UPDATES_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame);
    return checkUpdates ? checkUpdates() : 'unavailable';
  });
  ipcMain.handle(RUNTIME_INFO_CHANNEL, async (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame);
    const updateRecovery=updatePolicy && await pendingUpdate(runtime,updatePolicy,app.getPath('userData'));
    return updateRecovery ? {...runtime,updateRecovery} : runtime;
  });
  const environments = new EnvironmentStore(app.getPath('userData'));
  ipcMain.handle(ENVIRONMENTS_CHANNEL, async (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    const [request] = args;
    const invalid = {ok:false, error:'invalid_environment'};
    if (!request || typeof request !== 'object' || !('action' in request)) return invalid;
    const size = Object.keys(request).length;
    if (request.action !== 'list' && (platformProbe || login || signingOut)) return {ok:false,error:'environment_busy'};
    try {
      switch (request.action) {
        case 'list':
          if (size !== 1) return invalid;
          break;
        case 'save':
          if (size !== 2 || !('name' in request) || typeof request.name !== 'string' || !activeEnvironment || !activeLogin) return invalid;
          environments.save(request.name,activeEnvironment);
          break;
        case 'forget':
          if (size !== 2 || !('id' in request) || typeof request.id !== 'string' || activeLogin) return invalid;
          signingOut = true;
          try {
            await environments.forget(request.id, saved =>
              new CredentialStore(app.getPath('userData'),safeStorage,saved.origin,saved.apiOrigin,saved.metadata).clear());
            verifiedPlatform = undefined;
          } finally { signingOut = false; }
          break;
        case 'leave': {
          if (size !== 1) return invalid;
          const current = activeLogin;
          verifiedPlatform = undefined;
          closeWorkbench();
          signingOut = true;
          try { await current?.leave(); } finally { signingOut = false; }
          // A damaged preferences file must never prevent the user from leaving.
          return {ok:true,environments:[]};
        }
        default: return invalid;
      }
      return {ok:true,environments:environments.list()};
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      return {ok:false,error:['invalid_environment','environment_name_taken','environment_limit'].includes(code) ? code : 'environment_storage'};
    }
  });
  ipcMain.handle(PLATFORM_PROBE_CHANNEL, async (event, ...args: unknown[]): Promise<PlatformProbe> => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    const [origin] = args;
    if (typeof origin !== 'string' || origin.length > 2048) return { error: 'invalid_platform_origin' };
    if (platformProbe || login || signingOut || activeLogin) return { error: 'probe_busy' };
    const probe = new AbortController();
    platformProbe = probe;
    verifiedPlatform = undefined;
    closeWorkbench();
    try {
      const metadata = await discoverPlatform(origin, { signal: probe.signal });
      if (probe.signal.aborted) return { error: 'discovery_unreachable' };
      const requiresIdentityConfirmation = new URL(origin).protocol === 'http:';
      verifiedPlatform = { origin, metadata, requiresIdentityConfirmation };
      return { issuer: metadata.issuer, clientId: metadata.client_id, requiresIdentityConfirmation };
    } catch (error) {
      return { error: error instanceof DiscoveryError ? error.code : 'discovery_unreachable' };
    } finally {
      platformProbe = undefined;
    }
  });
  ipcMain.handle(SIGN_IN_CHANNEL, async (event, ...args: unknown[]): Promise<SignInResult> => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    const loginWindow = window;
    if (login || signingOut || activeLogin) return { error: 'login_busy' };
    const [origin, confirmation] = args;
    const verified = verifiedPlatform;
    if (!verified || origin !== verified.origin) return { error: 'platform_not_verified' };
    if (verified.requiresIdentityConfirmation && (!confirmation || typeof confirmation !== 'object'
      || !('issuer' in confirmation) || confirmation.issuer !== verified.metadata.issuer
      || !('clientId' in confirmation) || confirmation.clientId !== verified.metadata.client_id)) {
      return { error: 'identity_mismatch' };
    }
    const providedApiOrigin = verified.requiresIdentityConfirmation && confirmation && typeof confirmation === 'object'
      && 'apiOrigin' in confirmation ? confirmation.apiOrigin : undefined;
    const apiOrigin = httpsApiOrigin(verified.requiresIdentityConfirmation ? providedApiOrigin : verified.origin);
    if (providedApiOrigin !== undefined && !apiOrigin) return { error: 'invalid_api_origin' };
    closeWorkbench();
    const attempt = new AbortController();
    login = attempt;
    const smokeBrowser = smoke ? process.env['HARNIQO_SMOKE_BROWSER_EXECUTABLE'] : undefined;
    // A separate in-memory Chromium session uses the OS trust store without giving the renderer network access.
    const identitySession = session.fromPartition('harniqo-oidc-' + createHash('sha256').update(verified.origin).digest('hex'), { cache: false });
    const fetchIdentity: typeof fetch = (url, init) =>
      identitySession.fetch(url instanceof URL ? url.href : url, { ...init, credentials: 'omit' });
    // The HTTP response cannot grant scopes beyond the desktop login defaults.
    const metadata = verified.requiresIdentityConfirmation
      ? { ...verified.metadata, required_scopes: ['openid', 'profile'] }
      : verified.metadata;
    try {
      const environment = { origin:verified.origin, apiOrigin, metadata };
      if (confirmation && typeof confirmation === 'object' && 'savedId' in confirmation
        && !environments.matches(confirmation.savedId,environment)) return {error:'identity_mismatch'};
      const transport = smoke && process.env['NODE_EXTRA_CA_CERTS'] ? fetch : fetchIdentity;
      const store = new CredentialStore(app.getPath('userData'), safeStorage, verified.origin, apiOrigin, metadata);
      const canRemember = !smoke && await store.available();
      const saved = canRemember ? await store.load() : undefined;
      attempt.signal.throwIfAborted();
      const details = ['控制面 ' + new URL(verified.origin).origin, '身份服务 ' + metadata.issuer,
        '客户端 ID ' + metadata.client_id, ...(apiOrigin ? ['业务地址 ' + apiOrigin] : [])].join('\n');
      let current: DesktopLogin | undefined;
      let remember = false;
      if (saved) {
        const choice = await dialog.showMessageBox(loginWindow, {
          type: 'question', message: '继续使用已保存的账号 ' + saved.account.displayName + '？',
          detail: details, buttons: ['继续登录', '换账号并移除本机记录', '取消'],
          defaultId: 2, cancelId: 2, noLink: true, signal: attempt.signal,
        });
        if (choice.response !== 0 && choice.response !== 1) return { error: 'login_cancelled' };
        attempt.signal.throwIfAborted();
        if (choice.response === 0) {
          current = new DesktopLogin(saved, metadata, transport, store);
          if (!await current.current()) current = undefined;
        } else if (!await store.clear()) return { error: 'login_failed' };
      }
      if (!current) {
        const fresh = await signIn(metadata, async url => {
          if (smokeBrowser) {
            await promisify(execFile)(smokeBrowser, [url], { signal: attempt.signal, timeout: 18000 });
            return;
          }
          const authorizationOrigin = new URL(url).origin;
          const consent = await dialog.showMessageBox(loginWindow, {
            type: 'question',
            message: '在系统浏览器登录 Harniqo',
            detail: details + '\n浏览器将打开 ' + authorizationOrigin,
            ...(canRemember ? { checkboxLabel: '在此设备记住登录（需身份服务支持续期）', checkboxChecked: false } : {}),
            buttons: ['继续', '取消'], defaultId: 1, cancelId: 1, noLink: true,
            signal: attempt.signal,
          });
          if (consent.response !== 0) attempt.abort();
          remember = canRemember && consent.checkboxChecked;
          attempt.signal.throwIfAborted();
          await shell.openExternal(url);
        }, attempt.signal, transport);
        attempt.signal.throwIfAborted();
        const persisted = remember && await store.save(fresh);
        current = new DesktopLogin(fresh, metadata, transport, persisted ? store : undefined);
        if (remember && !persisted) await dialog.showMessageBox(loginWindow, {
          type: 'warning', message: '本次登录仅在当前窗口有效。未能保存续期凭据。', signal: attempt.signal,
        });
      }
      const signedIn = await current.current();
      if (attempt.signal.aborted) {
        await current.logout();
        return { error: 'login_cancelled' };
      }
      if (!signedIn) return { error: 'login_failed' };
      const apiSession = session.fromPartition('harniqo-workbench-' + credentialBinding(verified.origin,apiOrigin,metadata), { cache: false });
      const transportApi: typeof fetch = (url, init) =>
        apiSession.fetch(url instanceof URL ? url.href : url, electronUploadInit(init));
      const fetchApi = smoke ? bindSmokeSession(apiSession, transportApi) : transportApi;
      let available = Notification.isSupported();
      let notice: Notification | undefined;
      workbench = new DesktopWorkbench(apiOrigin, signedIn.accessToken, signedIn.expiresAt, fetchApi, runtime, {
        available: () => available,
        show(body, projectId, runId) {
          if (!window || window.isDestroyed() || window.isFocused() || !available) return;
          notice?.close();
          const owner = window;
          const sent = new Notification({ title: 'Harniqo', body });
          notice = sent;
          sent.once('failed', () => {
            if (notice === sent) { available = false; notice = undefined; }
          });
          sent.once('click', () => {
            if (notice !== sent || activeLogin !== current || owner.isDestroyed() || owner.webContents.isDestroyed()) return;
            notice = undefined;
            if (owner.isMinimized()) owner.restore();
            owner.show();
            owner.focus();
            owner.webContents.send(TASK_NOTICE_CHANNEL, projectId, runId);
          });
          sent.show();
        },
        close() { notice?.close(); notice = undefined; },
      }, current, {
        dir: app.getPath('userData'), origin: verified.origin, issuer: metadata.issuer,
        clientId: metadata.client_id, subject: signedIn.account.subject,
      });
      activeEnvironment = environment;
      activeLogin = current;
      current.watch(account => {
        if (activeLogin !== current) return;
        if (!account) closeWorkbench();
        if (!loginWindow.isDestroyed() && !loginWindow.webContents.isDestroyed()) loginWindow.webContents.send(LOGIN_CHANGED_CHANNEL,account);
      });
      return { account: signedIn.account };
    } catch {
      return { error: attempt.signal.aborted ? 'login_cancelled' : 'login_failed' };
    } finally {
      login = undefined;
    }
  });
  ipcMain.handle(SIGN_OUT_CHANNEL, async (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame);
    login?.abort();
    const current = activeLogin;
    closeWorkbench();
    if (!current) return 'local_only';
    signingOut = true;
    try { return await current.logout(); }
    finally { signingOut = false; }
  });
  ipcMain.handle(LIST_MANAGEMENT_PROJECTS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.managementProjects(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(CREATE_PROJECT_DEPLOYMENT_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    return workbench?.createProjectDeployment(args[0],args[1],args[2]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(MCP_SECRET_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    return workbench?.mcpSecret(args[0],args[1],args[2]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(LIST_MCP_INSTALLATIONS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.mcpInstallations(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_PROJECT_DEPLOYMENTS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.projectDeployments(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_PREPARATION_MEMBERS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 4);
    return workbench?.preparationMembers(args[0], args[1], args[2], args[3]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_DEPLOYMENT_PREPARATIONS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    return workbench?.preparations(args[0], args[1], args[2]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(READ_DEPLOYMENT_PREPARATION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    return workbench?.readPreparation(args[0], args[1], args[2]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(START_DEPLOYMENT_PREPARATION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 6);
    return workbench?.startPreparation(args[0], args[1], args[2], args[3], args[4], args[5]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(CHANGE_DEPLOYMENT_PREPARATION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 6);
    return workbench?.changePreparation(args[0], args[1], args[2], args[3], args[4], args[5]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(READ_DEPLOYMENT_CONFIGURATION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.readConfiguration(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_DEPLOYMENT_CONFIGURATION_OPTIONS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    return workbench?.configurationOptions(args[0], args[1], args[2]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(SAVE_DEPLOYMENT_DRAFT_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 5);
    return workbench?.saveConfigurationDraft(args[0], args[1], args[2], args[3], args[4]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_CONFIGURATION_HISTORY_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    return workbench?.configurationHistory(args[0], args[1], args[2]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(REQUEST_MODEL_CHECK_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 5);
    return workbench?.requestModelCheck(args[0], args[1], args[2], args[3], args[4]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(MODEL_SECRET_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 4);
    return workbench?.modelSecret(args[0],args[1],args[2],args[3]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(RETIRE_CONFIGURATION_OPTION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 5);
    return workbench?.retireConfiguration(args[0], args[1], args[2], args[3], args[4]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(PUBLISH_DEPLOYMENT_REVISION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 4);
    return workbench?.publishConfiguration(args[0], args[1], args[2], args[3]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(DEPLOYMENT_ROLLOUT_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 4);
    return workbench?.deploymentRollout(args[0], args[1], args[2], args[3]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(READ_DEPLOYMENT_LIFECYCLE_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.deploymentLifecycle(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(READ_DEPLOYMENT_ADMISSION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.readAdmission(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(SET_DEPLOYMENT_ADMISSION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 6);
    return workbench?.setAdmission(args[0], args[1], args[2], args[3], args[4], args[5]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_WORKBENCH_PROJECTS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.listWorkbenchProjects(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(SELECT_WORKBENCH_PROJECT_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    if (!workbench) return { ok: false, error: 'sign_in_required' };
    const next = workbench.switchProject(args[0]);
    if (!next) return { ok: false, error: 'deployment_changed' };
    workbench = next;
    return next.list();
  });
  ipcMain.handle(LIST_HARNESS_DEPLOYMENTS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame);
    return workbench?.list() ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_RUNTIME_RELEASES_CHANNEL, (event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,1);
    return workbench?.runtimeReleases(args[0]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(CHANGE_MCP_AUTHORIZATION_CHANNEL, (event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,4);
    const owner=window;
    return workbench?.changeMcpAuthorization(args[0],args[1],args[2],args[3],async (url,service,scopes,signal)=>{
      const consent=await dialog.showMessageBox(owner,{
        type:'question',message:'在系统浏览器授权 MCP 工具',
        detail:service+'\n授权服务 '+new URL(url).origin+'\n请求权限 '+scopes.join('、'),
        buttons:['继续','取消'],defaultId:1,cancelId:1,noLink:true,signal,
      });
      signal.throwIfAborted();
      if(consent.response!==0) throw new Error('cancelled');
      await shell.openExternal(url);
    }) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(READ_SESSION_CAPABILITIES_CHANNEL, (event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,2);
    return workbench?.sessionCapabilities(args[0],args[1]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(LIST_TASKS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    return workbench?.listTasks(args[0], args[1], args[2]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(MARK_TASK_READ_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.markTaskRead(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_QUESTIONS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.listQuestions(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(ANSWER_QUESTION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 5);
    return workbench?.answerQuestion(args[0], args[1], args[2], args[3], args[4]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_APPROVALS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.listApprovals(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(RESPOND_APPROVAL_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    return workbench?.respondApproval(args[0], args[1], args[2]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_SESSION_BRANCHES_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.listBranches(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(READ_SESSION_BRANCH_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.readBranch(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(READ_BRANCH_INPUTS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.branchInputs(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(CREATE_SESSION_BRANCH_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.createBranch(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_HARNESS_RUNS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    return workbench?.history(args[0], args[1], args[2]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(START_HARNESS_RUN_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 8);
    if (typeof args[4] !== 'string' || typeof args[5] !== 'boolean') throw new Error('DESKTOP_REQUEST_DENIED');
    return workbench?.start(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(RECOVER_HARNESS_SUBMISSION_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    const owner = window;
    assertDesktopRequest(event, args, owner.webContents, owner.webContents.mainFrame, 4);
    return workbench?.recoverSubmission(args[0], args[1], args[2], async () =>
      (await dialog.showMessageBox(owner, {
        type: 'warning', message: '移除本机的提交记录？',
        detail: '平台暂未查到回执。移除记录不会取消云端任务，重新提交可能重复执行。',
        buttons: ['保留记录', '移除本机记录'], defaultId: 0, cancelId: 0, noLink: true,
      })).response === 1, args[3]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(READ_HARNESS_UPLOAD_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.readUpload(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(EDIT_HARNESS_UPLOAD_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.editUpload(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(SELECT_HARNESS_FILES_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    const owner = window;
    return workbench?.chooseFiles(args[0], async () => {
      const defaultPath = smoke ? inputDrill(process.env)?.pickerDirectory : undefined;
      const result = await dialog.showOpenDialog(owner, { title: '选择运行输入文件', properties: ['openFile', 'multiSelections'],
        ...(defaultPath && { defaultPath }),
        buttonLabel: '添加文件', message: '最多 16 个文件，单个 64 MiB，总计 256 MiB。选择后保存本次内容。' });
      return result.canceled || owner.isDestroyed() ? [] : result.filePaths;
    }) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(REMOVE_HARNESS_FILE_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.removeFile(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(CLEAR_HARNESS_FILES_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame);
    return workbench?.clearFiles() ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(RUN_DIAGNOSTIC_CHANNEL,(event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,1);
    const owner=window;
    return workbench?.runDiagnostic(args[0],async name=>{
      const result=await dialog.showSaveDialog(owner,{title:'保存脱敏诊断包',defaultPath:suggestedDownload(name),
        filters:[{name:'JSON',extensions:['json']}],buttonLabel:'保存到本机'});
      return result.canceled||owner.isDestroyed()?undefined:result.filePath;
    }) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(READ_LOCAL_REPORT_CHANNEL,async (event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    const owner=window;
    const folder=args[0]==='folder';
    assertDesktopRequest(event,args,owner.webContents,owner.webContents.mainFrame,folder?1:0);
    try {
      if(folder) {
        const result=await dialog.showOpenDialog(owner,{title:'打开对账文件夹',properties:['openDirectory'],
          ...(smoke && process.env.HARNIQO_SMOKE_LOCAL_PICKER?.startsWith('folder:') &&
            {defaultPath:path.join(app.getPath('userData'),'audit')})});
        if(result.canceled||owner.isDestroyed()) return {ok:true,snapshot:null};
        if(result.filePaths.length!==1) throw Error();
        return {ok:true,snapshot:await readAuditFolder(result.filePaths[0]!)};
      }
      const result=await dialog.showOpenDialog(owner,{title:'打开一份实验报告或一对来源与重跑报告，可附带评分证据与轨迹',properties:['openFile','multiSelections'],
        filters:[{name:'Harniqo 实验报告、评分证据与轨迹',extensions:['json']}]});
      if(smoke) observeReportSelection(result);
      if(result.canceled||owner.isDestroyed()) return {ok:true,snapshot:null};
      return {ok:true,snapshot:await readLocalReport(result.filePaths)};
    } catch(error) {
      if(error instanceof TrialBillingConflict)
        return {ok:false,error:'invalid_trial_billing',ordinal:error.ordinal,reason:error.reason};
      return {ok:false,error:'invalid_local_report'};
    }
  });
  ipcMain.handle(EXPERIMENT_CHANNEL,(event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,1);
    const owner=window;
    return workbench?.experiment(args[0],async (name,directory)=>{
      if(directory) {
        const result=await dialog.showOpenDialog(owner,{
          title:'选择对账报告和全部评分原件的保存位置',buttonLabel:'在此新建文件夹',
          ...(smoke && process.env.HARNIQO_SMOKE_MIXED_DRILL?.startsWith('site-audit:') &&
            {defaultPath:path.join(app.getPath('userData'),'audit')}),
          properties:['openDirectory','createDirectory']});
        return result.canceled||owner.isDestroyed()?undefined:result.filePaths[0];
      }
      // A packaged export drill still requires the native save sheet. Suggest
      // its private profile so it doesn't leave reports in the user's Downloads.
      const file=suggestedDownload(name);
      const defaultPath=smoke && /^orders-(?:export|withdraw|reassign):/u.test(process.env.HARNIQO_SMOKE_COMPARISON_DRILL??'')
        ?path.join(app.getPath('userData'),file):file;
      const result=await dialog.showSaveDialog(owner,{title:name.startsWith('harniqo-audit-')?'保存实验对账报告':name.startsWith('harniqo-experiment-')?'保存脱敏实验清单与报告':
        name.startsWith('harniqo-trace-')?'保存脱敏试验轨迹':'保存评分证据',defaultPath,
        filters:[{name:'JSON',extensions:['json']}],buttonLabel:'保存'});
      return result.canceled||owner.isDestroyed()?undefined:result.filePath;
    }) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(DATASET_CHANNEL,(event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,1);
    return workbench?.dataset(args[0]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(COMPARISON_CHANNEL,(event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,2);
    const owner=window;
    return workbench?.comparison(args[0],args[1],async name=>{
      const result=await dialog.showSaveDialog(owner,{title:'保存对比结果摘要',defaultPath:suggestedDownload(name),
        filters:[{name:'JSON',extensions:['json']}],buttonLabel:'保存'});
      return result.canceled||owner.isDestroyed()?undefined:result.filePath;
    }) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(EXPORT_TASK_CHANNEL,(event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,2);
    const owner=window;
    return workbench?.exportTaskData(args[0],args[1],async name=>{
      const result=await dialog.showSaveDialog(owner,{title:'保存任务数据包',defaultPath:suggestedDownload(name),
        filters:[{name:'TAR',extensions:['tar']}],buttonLabel:'保存到本机'});
      return result.canceled||owner.isDestroyed()?undefined:result.filePath;
    }) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(DISPOSITION_CHANNEL,(event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,3);
    return workbench?.taskDisposition(args[0],args[1],args[2]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(RETENTION_CHANNEL, (event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,2);
    return workbench?.retentionSettings(args[0],args[1]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(READ_AUDIT_CHANNEL,(event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,1);
    return workbench?.readAudit(args[0]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(READ_TEAM_CHANNEL,(event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,1);
    return workbench?.readTeam(args[0]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(CHANGE_TEAM_CHANNEL,(event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    const owner=window;
    assertDesktopRequest(event,args,owner.webContents,owner.webContents.mainFrame,1);
    return workbench?.changeTeam(args[0],async detail=>(await dialog.showMessageBox(owner,{
      type:'question',message:'确认更改团队权限或项目设置？',detail,
      buttons:['确认更改','取消'],defaultId:1,cancelId:1,noLink:true,
    })).response===0) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(USAGE_LIMITS_CHANNEL, (event,...args:unknown[])=>{
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,2);
    return workbench?.usageLimits(args[0],args[1]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(READ_PROJECT_RUN_BUDGET_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.projectBudget(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(READ_HARNESS_RUN_EVENTS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.events(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(READ_HARNESS_RUN_USAGE_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.usage(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_HARNESS_INPUTS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.inputs(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(LIST_HARNESS_ARTIFACTS_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    return workbench?.artifacts(args[0]) ?? { ok: false, error: 'sign_in_required' };
  });
  const renderPreview = createPreviewer(root, manifest['/preview.js']);
  ipcMain.handle(PREVIEW_HARNESS_ARTIFACT_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 5);
    return workbench?.previewArtifact(args[0], args[1], args[2], args[3], renderPreview, args[4]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(SAVE_HARNESS_ARTIFACT_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 3);
    const owner = window;
    return workbench?.saveArtifact(args[0], args[1], async (name, isInput) => {
      const result = await dialog.showSaveDialog(owner, { title: isInput ? '保存输入附件' : '保存运行产物', defaultPath: suggestedDownload(name), buttonLabel: '保存' });
      return result.canceled || owner.isDestroyed() ? undefined : result.filePath;
    }, args[2]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(FOLLOW_HARNESS_RUN_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.follow(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(UNFOLLOW_HARNESS_RUN_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 1);
    workbench?.unfollow(args[0]);
  });
  ipcMain.handle(READ_HARNESS_RUN_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 2);
    return workbench?.read(args[0], args[1]) ?? { ok: false, error: 'sign_in_required' };
  });
  ipcMain.handle(RERUN_HARNESS_RUN_CHANNEL, (event,...args:unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event,args,window.webContents,window.webContents.mainFrame,3);
    return workbench?.rerun(args[0],args[1],args[2]) ?? {ok:false,error:'sign_in_required'};
  });
  ipcMain.handle(STOP_HARNESS_RUN_CHANNEL, (event, ...args: unknown[]) => {
    if (!window || window.isDestroyed()) throw new Error('DESKTOP_REQUEST_DENIED');
    assertDesktopRequest(event, args, window.webContents, window.webContents.mainFrame, 4);
    return workbench?.stop(args[0], args[1], args[2], args[3]) ?? { ok: false, error: 'sign_in_required' };
  });
}

function closeWorkbench(): void {
  activeLogin?.detach();
  activeEnvironment = undefined;
  activeLogin = undefined;
  workbench?.close();
  workbench = undefined;
}

function createWindow(): void {
  window = new BrowserWindow({
    title: 'Harniqo', width: 1100, height: 760, minWidth: 640, minHeight: 520,
    show: false, backgroundColor: '#f5f6f8', autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, devTools: false,
      navigateOnDragDrop: false, spellcheck: false,
    },
  });
  const current = window;
  current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  current.webContents.on('will-navigate', (event) => event.preventDefault());
  current.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  current.webContents.on('will-redirect', (event) => event.preventDefault());
  current.webContents.on('will-attach-webview', (event) => event.preventDefault());
  current.webContents.on('preload-error', () => smoke ? finishSmoke(new SmokeFailure('PRELOAD_FAILED')) : console.error('Harniqo preload failed'));
  current.webContents.on('render-process-gone', () => smoke ? finishSmoke(new SmokeFailure('RENDERER_GONE')) : (closeWorkbench(), app.exit(1)));
  current.webContents.on('did-fail-load', (_event, code) => { if (smoke) finishSmoke(new SmokeFailure(`RENDERER_LOAD_FAILED: ${code}`)); });
  if (!smoke) current.once('ready-to-show', () => current.show());
  current.on('closed', () => {
    if (window !== current) return;
    platformProbe?.abort();
    login?.abort();
    closeWorkbench();
    verifiedPlatform = undefined;
    window = null;
  });
  if (smoke) current.webContents.once('did-finish-load', () => {
    void inspectNativeWindow(current, runtime, process.env['HARNIQO_SMOKE_EXPECT_PACKAGED'] === '1').then((receipt) => finishSmoke(undefined, receipt), (error: unknown) => finishSmoke(error instanceof Error ? error : new Error('NATIVE_SMOKE_FAILED')));
  });
  void current.loadURL(APP_URL).catch(() => {
    if (smoke) finishSmoke(new SmokeFailure('RENDERER_LOAD_FAILED'));
    else { console.error('Harniqo could not load its local assets'); app.exit(1); }
  });
}

if (!smoke && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus(); } });
  void app.whenReady().then(async () => { await configureAssets(); createWindow(); }).catch(() => {
    if (smoke) finishSmoke(new SmokeFailure('STARTUP_FAILED'));
    else { console.error('Harniqo startup failed'); app.exit(1); }
  });
  app.on('before-quit', () => closeWorkbench());
  app.on('activate', () => { if (runtime && !window) createWindow(); });
  app.on('window-all-closed', () => { if (smoke) finishSmoke(new SmokeFailure('WINDOW_CLOSED')); else if (process.platform !== 'darwin') app.quit(); });
}

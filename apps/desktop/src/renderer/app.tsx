import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { SavedEnvironment, UpdateResult, PlatformProbe, RuntimeInfo, SignedInAccount, SignInResult } from '../shared/interface';
import { DESKTOP_TELEMETRY } from '../shared/interface';
import { LocalReportReader } from './local-report';
import { Workbench } from './workbench';

const probeErrors: Record<Extract<PlatformProbe, { error: string }>['error'], string> = {
  invalid_platform_origin: '请输入平台的 HTTP 或 HTTPS 地址，只填写协议、主机名和可选端口。',
  certificate_rejected: '证书校验失败。请核对平台主机名、证书有效期及受信证书链。',
  discovery_timeout: '探测超时，请检查网络和平台服务。',
  discovery_unreachable: '无法访问平台，请检查地址、网络和服务状态。',
  discovery_http_status: '未收到身份发现配置，请核对 Harniqo 控制面地址。',
  identity_not_configured: '已连到 Harniqo 控制面。登录服务待配置。',
  invalid_discovery: '平台返回的身份发现配置不符合 Harniqo 契约。',
  discovery_too_large: '平台返回的身份发现配置超出大小限制。',
  probe_busy: '正在检查另一个平台地址，请稍候。',
  user_action_required: '请使用“测试连接”按钮发起探测。',
};

type LoginError = Extract<SignInResult, { error: string }>['error'] | 'login_expired' | 'sign_out_failed';
const loginErrors: Record<LoginError, string> = {
  user_action_required: '请使用“在浏览器登录”按钮开始登录。',
  identity_mismatch: '身份配置不匹配，请核对管理员提供的地址和客户端 ID。',
  invalid_api_origin: '请输入管理员提供的 HTTPS 业务接口地址，只填写协议、主机名和可选端口。',
  platform_not_verified: '请重新测试平台连接后再登录。',
  login_busy: '正在等待浏览器登录，请稍候。',
  login_failed: '登录未完成，请检查浏览器并重试。',
  login_cancelled: '已取消登录。',
  login_expired: '登录已过期，请重新登录。',
  sign_out_failed: '退出未完成，请重试。',
};

type LoginState =
  | { status: 'signing_in' | 'cancelling' | 'cancel_failed'; pending: Promise<SignInResult> }
  | { status: 'signed_out'; result: 'revoked' | 'local_only' | 'clear_failed'; completeAddress: boolean }
  | { status: 'signed_in'; account: SignedInAccount; identityOnly: boolean; error?: 'sign_out_failed' }
  | { status: 'signing_out'; account: SignedInAccount; identityOnly: boolean }
  | { status: 'error'; error: LoginError };

const updateMessages: Record<UpdateResult,string> = {
  user_action_required:'请点击检查更新。', unavailable:'此安装包未配置更新渠道。', busy:'正在处理更新。', current:'此渠道没有更高版本。',
  check_failed:'无法获取可信的更新信息。请检查网络、系统时间和发布渠道后重试。',
  download_failed:'下载或完整性校验失败。当前版本可以继续使用，请重新检查更新。',
  cancelled:'已取消下载。', deferred:'已保留安装包。再次检查更新即可继续安装。',
  changed:'发布内容已变更，已停止安装。请重新检查更新。',
  launch_failed:'无法打开系统安装器。当前版本可以继续使用，请检查安装权限后重新检查更新。', opened:'已请求系统打开安装器。'
};

function DesktopUpdates({channel,recovery}: {channel:'stable'|'preview'; recovery:RuntimeInfo['updateRecovery']}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(!recovery ? '' : recovery.stage==='staged'
    ? '发现 '+recovery.version+' 的安装包。检查更新后可重新校验并继续安装。'
    : recovery.version+' 的安装包下载未完成。检查更新后可重新下载。');
  async function check() {
    setBusy(true);
    setMessage('正在检查发布信息或下载已确认的更新…');
    try { setMessage(updateMessages[await window.harniqo.checkForUpdates()]); }
    catch { setMessage(updateMessages.check_failed); }
    finally { setBusy(false); }
  }
  return <section className="desktop-updates" aria-label="客户端更新">
    <button type="button" disabled={busy} onClick={check}>检查更新（{channel === 'stable' ? '稳定版' : '预览版'}）</button>
    <span role="status">{message}</span>
  </section>;
}

const environmentErrors: Record<string,string> = {
  invalid_environment: '请检查环境名称和连接地址，名称最多 64 个字符。',
  environment_name_taken: '该名称已用于另一个环境，请换个名称。',
  environment_limit: '本机环境列表已满，请先移除不用的环境。',
  environment_busy: '当前连接操作尚未完成，请稍后重试。',
  environment_storage: '无法读写本机环境列表，请检查目录权限和磁盘空间。',
};

export function App() {
  const [saved, setSaved] = useState<SavedEnvironment[]>([]);
  const [selected, setSelected] = useState<SavedEnvironment>();
  const [confirm, setConfirm] = useState<'leave' | 'forget'>();
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState('');
  const picker = useRef<HTMLSelectElement>(null);
  const switchButton = useRef<HTMLButtonElement>(null);
  const forgetButton = useRef<HTMLButtonElement>(null);
  const addressField = useRef<HTMLInputElement>(null);
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  const [failed, setFailed] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [checking, setChecking] = useState(false);
  const [connection, setConnection] = useState<{ origin: string; probe: PlatformProbe }>();
  const [login, setLogin] = useState<LoginState>();
  const probe = connection?.probe;
  const platform = probe && 'issuer' in probe ? probe : undefined;
  const account = login && 'account' in login ? login.account : undefined;
  const identityOnly = login && 'identityOnly' in login && login.identityOnly;
  const showWorkspace = login?.status === 'signed_in' && !login.identityOnly;
  const loginError = login && 'error' in login ? login.error : undefined;
  const signingIn = login?.status === 'signing_in' || login?.status === 'cancelling' || login?.status === 'cancel_failed';
  const signingOut = login?.status === 'signing_out';
  useEffect(() => {
    if (login?.status === 'signed_in') {
      const title = document.getElementById(login.identityOnly ? 'complete-connection' : 'workbench-title');
      title?.focus({preventScroll:true});
      window.scrollTo(0,0);
    }
  }, [login?.status, identityOnly]);
  const platformLocked = checking || signingIn || !!account || editing || !!confirm;
  const mismatch = !!(selected && platform &&
    (selected.issuer !== platform.issuer || selected.clientId !== platform.clientId));
  useEffect(() => {
    let live = true;
    void window.harniqo.environments({action:'list'}).then(result => {
      if (!live) return;
      if (result.ok) setSaved(result.environments);
      else setNotice(environmentErrors.environment_storage!);
    }).catch(() => { if (live) setNotice(environmentErrors.environment_storage!); });
    return () => { live = false; };
  }, []);

  function chooseEnvironment(item?: SavedEnvironment) {
    setConnection(undefined);
    setLogin(undefined);
    setSelected(item);
    setAddress(item?.origin ?? '');
    setConfirm(undefined);
    setNotice('');
  }

  function cancelConfirmation() {
    const trigger = confirm === 'leave' ? switchButton : forgetButton;
    setConfirm(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  }

  async function editEnvironment(action: 'save' | 'forget' | 'leave', name = '') {
    if (editing || signingIn || checking || signingOut) return;
    if (action === 'forget' && (!selected || account)) return;
    if (action !== 'forget' && !account) return;
    setEditing(true);
    setNotice('');
    setConfirm(undefined);
    if (action === 'leave') setLogin({status:'signing_out',account:account!,identityOnly:!!identityOnly});
    try {
      const result = await window.harniqo.environments(action === 'save' ? {action,name}
        : action === 'forget' ? {action,id:selected!.id} : {action});
      if (!result.ok) {
        if (action === 'leave') setLogin({status:'signed_in',account:account!,identityOnly:!!identityOnly,error:'sign_out_failed'});
        setNotice(environmentErrors[result.error] ?? '环境操作未完成，请重试。');
        return;
      }
      if (action !== 'leave') setSaved(result.environments);
      if (action === 'save') {
        setSelected(result.environments[0]);
        setNotice('已保存连接信息。登录凭据按登录时的选择单独管理。');
      } else {
        chooseEnvironment();
        setNotice(action === 'leave' ? '已离开原环境，云端任务继续运行。' : '已移除本机环境和对应的登录记录。');
        requestAnimationFrame(() => (picker.current ?? addressField.current)?.focus());
      }
    } catch {
      if (action === 'leave') setLogin({status:'error',error:'sign_out_failed'});
      setNotice('环境操作未完成，请重试。');
    } finally { setEditing(false); }
  }

  async function readRuntime(): Promise<void> {
    setFailed(false);
    try { setRuntime(await window.harniqo.getRuntimeInfo()); }
    catch { setFailed(true); }
  }
  useEffect(() => { setMounted(true); void readRuntime(); }, []);

  useEffect(() => window.harniqo.onLoginChanged(account => {
    if (!account) setConfirm(undefined);
    setLogin(current => current?.status !== 'signed_in' ? current
      : account && account.subject === current.account.subject && account.issuer === current.account.issuer
        ? { ...current, account }
        : { status: 'error', error: 'login_expired' });
  }), []);

  async function checkPlatform(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (platformLocked) return;
    const address = String(new FormData(event.currentTarget).get('platform') ?? '').trim();
    setChecking(true);
    setNotice('');
    setConnection(undefined);
    setLogin(undefined);
    try { setConnection({ origin: address, probe: await window.harniqo.probePlatform(address) }); }
    catch { setConnection({ origin: address, probe: { error: 'discovery_unreachable' } }); }
    finally { setChecking(false); }
  }

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (platformLocked || mismatch || !connection || !platform) return;
    const fields = new FormData(event.currentTarget);
    const apiOrigin = String(fields.get('apiOrigin') ?? '').trim();
    // Adding the first API origin creates a separate credential binding. Never
    // reuse the saved login-only identifier or edit a bound endpoint in place.
    const addingApi = !!selected && !selected.apiOrigin && !!apiOrigin && platform.requiresIdentityConfirmation;
    const target = selected?.apiOrigin || apiOrigin;
    const confirmation = selected ? {
      ...(!addingApi && {savedId:selected.id}), issuer:selected.issuer, clientId:selected.clientId,
      ...(target && {apiOrigin:target}),
    } : platform.requiresIdentityConfirmation ? {
      issuer: String(fields.get('issuer') ?? '').trim(),
      clientId: String(fields.get('clientId') ?? '').trim(),
      ...(apiOrigin && { apiOrigin }),
    } : undefined;
    const attempt = { status: 'signing_in', pending: window.harniqo.signIn(connection.origin, confirmation) } as const;
    setLogin(attempt);
    try {
      const result = await attempt.pending;
      const next: LoginState = 'account' in result
        ? { status: 'signed_in', account: result.account, identityOnly:platform.requiresIdentityConfirmation && !confirmation?.apiOrigin }
        : { status: 'error', error: result.error };
      setLogin(current => current === attempt ? next : current);
    } catch {
      setLogin(current => current === attempt ? { status: 'error', error: 'login_failed' } : current);
    }
  }

  async function cancelSignIn() {
    if (login?.status !== 'signing_in' && login?.status !== 'cancel_failed') return;
    // Retire the attempt immediately. Neither IPC reply alone unlocks a new login.
    const {pending} = login;
    setLogin({ status: 'cancelling', pending });
    const [, result] = await Promise.allSettled([pending, window.harniqo.signOut()]);
    if (result.status === 'rejected') setLogin({ status: 'cancel_failed', pending });
    else if (result.value === 'clear_failed') setLogin({ status: 'signed_out', result: result.value, completeAddress: false });
    else setLogin({ status: 'error', error: 'login_cancelled' });
  }

  async function signOut() {
    if (login?.status !== 'signed_in') return;
    setLogin({ ...login, status: 'signing_out' });
    try {
      const result = await window.harniqo.signOut();
      setLogin({ status: 'signed_out', result, completeAddress:login.identityOnly });
    } catch {
      setLogin({ ...login, error: 'sign_out_failed' });
    }
  }

  const installer = runtime?.isPackaged && runtime.packageFormat;
  const channel = installer && {
    deb: ['Ubuntu · deb', 'deb 安装包 · 使用 APT 更新'],
    pkg: ['macOS · pkg', 'macOS 安装包'],
    msix: ['Windows · MSIX', 'Windows 安装包 · 在系统设置中卸载'],
  }[installer];
  return (
    <main className={account && !identityOnly ? "signed-in" : undefined} data-react-mounted={mounted ? 'true' : 'false'}>
      <header>
        <div className="brand"><span className="brand-mark" aria-hidden="true">H</span><span>Harniqo</span></div>
        <span className="edition">{channel ? channel[0] : '工程版本'}</span>
      </header>
      <section className="connection" aria-labelledby="connection-title"
        data-platform-state={checking ? 'checking' : probe ? ('issuer' in probe ? 'discovered'
          : probe.error === 'identity_not_configured' ? 'identity_pending' : 'error') : 'disconnected'}
        data-login-state={login?.status ?? 'idle'}>
        <h1 id="connection-title">{account ? '已连接平台' : '平台连接'}</h1>
        {!account && saved.length > 0 && <div className="environment-picker">
          <label htmlFor="saved-environment">本机环境</label>
          <select id="saved-environment" ref={picker} value={selected?.id ?? ''} disabled={platformLocked}
            onChange={event => chooseEnvironment(saved.find(item => item.id === event.currentTarget.value))}>
            <option value="">连接新环境</option>
            {saved.map(item => <option value={item.id} key={item.id}>{item.name} · {item.origin}</option>)}
          </select>
          {selected && <button ref={forgetButton} type="button" disabled={platformLocked} onClick={() => setConfirm('forget')}>移除环境</button>}
        </div>}
        {!account && <>
          <form onSubmit={(event) => void checkPlatform(event)} className="probe">
            <label htmlFor="platform-address">Harniqo 控制面地址（HTTP 或 HTTPS）</label>
            <div className="probe-controls">
              <input id="platform-address" name="platform" autoComplete="off" spellCheck={false}
                placeholder="https://platform.example.com" required maxLength={2048} disabled={platformLocked}
                value={address} ref={addressField} readOnly={!!selected}
                onChange={event => { setAddress(event.currentTarget.value); setConnection(undefined); setLogin(undefined); }} />
              <button type="submit" disabled={platformLocked}>测试连接</button>
            </div>
          </form>
          <div className="probe-result" aria-live="polite" aria-atomic="true">
            {checking ? '正在检查平台…' : probe && ('issuer' in probe
              ? <p>已读取平台身份配置。{!probe.requiresIdentityConfirmation && <>登录服务为 <bdi>{probe.issuer}</bdi>。</>}</p>
              : <p className={probe.error === 'identity_not_configured' ? undefined : 'probe-error'}
                data-probe-error={probe.error}>{probeErrors[probe.error]}</p>)}
          </div>
          {probe && 'error' in probe && probe.error === 'identity_not_configured' &&
            <div className="identity-fields">
              <p>请平台管理员在服务器上启用登录服务，然后再次点击「测试连接」。此处无需填写模型密钥。</p>
              <details>
                <summary>在哪里配置登录服务？</summary>
                <p>私有部署在 <code>site.json</code> 的 <code>identity</code> 中选择自有账号（standalone）或外部 OIDC（external）。</p>
                <p>单独运行控制面时，将 <code>HARNIQO_DISCOVERY_FILE</code> 指向含 issuer 和公开 client_id 的发现配置文件。重启服务后核对 <code>GET /v1/auth/discovery</code>。</p>
              </details>
            </div>}
        </>}
        {mismatch && <p role="alert" className="probe-error">身份服务或客户端 ID 与已保存的环境不同，已停止登录。请核对平台配置。</p>}
        {platform && !mismatch && <div className="platform-login">
          {!account && <form id="platform-login" onSubmit={(event) => void signIn(event)}>
            {platform.requiresIdentityConfirmation && <div className="identity-fields">
              <p id="identity-help">{selected ? '已载入之前确认的登录配置，请核对后继续。' : '通过 HTTP 连接时，请填写管理员提供的登录配置。'}</p>
              <div className="identity-inputs">
                <div>
                  <label htmlFor="identity-issuer">身份服务地址（HTTPS）</label>
                  <input id="identity-issuer" name="issuer" defaultValue={selected?.issuer ?? (login?.status === 'signed_out' ? platform.issuer : undefined)} readOnly={!!selected} type="url" pattern="https://.+" required maxLength={2048}
                    autoComplete="off" spellCheck={false} aria-describedby="identity-help" disabled={signingIn} />
                </div>
                <div>
                  <label htmlFor="identity-client-id">客户端 ID</label>
                  <input id="identity-client-id" name="clientId" defaultValue={selected?.clientId ?? (login?.status === 'signed_out' ? platform.clientId : undefined)} readOnly={!!selected} required maxLength={256}
                    autoComplete="off" spellCheck={false} aria-describedby="identity-help" disabled={signingIn} />
                </div>
                <div className="identity-api-origin">
                  <label htmlFor="identity-api-origin">业务接口地址（HTTPS，使用工作台必填）</label>
                  <input id="identity-api-origin" name="apiOrigin" defaultValue={selected?.apiOrigin} readOnly={!!selected?.apiOrigin} type="url" pattern="https://.+" maxLength={2048}
                    autoFocus={login?.status==='signed_out' && login.completeAddress && !selected?.apiOrigin}
                    autoComplete="off" spellCheck={false} aria-describedby="identity-api-help" disabled={signingIn} />
                  <p id="identity-api-help">填写管理员提供的业务接口地址才能选择 Harness 和下发指令。留空仅登录账号。
                    {selected && !selected.apiOrigin && ' 补充地址后将建立新连接，原环境保留。'}</p>
                </div>
              </div>
            </div>}
            <button id="platform-sign-in" type="submit" disabled={platformLocked}>在浏览器登录</button>
          </form>}
          <div className="login-result" role="status" aria-live="polite" aria-atomic="true">
            {login?.status === 'signing_in' && <p>请在系统浏览器完成登录。</p>}
            {login?.status === 'cancelling' && <p>正在取消登录…</p>}
            {login?.status === 'cancel_failed' && <p className="probe-error">取消未完成，请重试取消登录。</p>}
            {account && <p>已登录 <bdi>{account.displayName}</bdi></p>}
            {login?.status === 'signed_out' && <p>已退出此客户端。{login.result === 'revoked' ? '身份服务已确认撤销请求。'
              : login.result === 'local_only' ? '身份服务未确认撤销，请在身份服务中检查会话。'
              : '设备上的登录记录未能删除，请在身份服务中撤销会话。'}</p>}
            {loginError && <p className="probe-error" data-login-error={loginError}>{loginErrors[loginError]}</p>}
          </div>
          {signingIn && <button type="button" disabled={login.status === 'cancelling'} onClick={() => void cancelSignIn()}>取消登录</button>}
          {identityOnly && <div className="identity-fields">
            <h2 id="complete-connection" tabIndex={-1}>还需业务地址才能下发指令</h2>
            <p>当前仅完成账号登录。退出后填写管理员提供的 HTTPS 业务接口地址，再登录即可进入工作台。</p>
          </div>}
          {account && !identityOnly && <details className="environment-save"><summary>保存当前环境</summary>
            {selected && !selected.apiOrigin && <p>请用新名称保存工作台连接。原登录环境会保留。</p>}
            <form className="environment-picker" onSubmit={event => {
              event.preventDefault();
              void editEnvironment('save', String(new FormData(event.currentTarget).get('name') ?? '').trim());
            }}>
              <label htmlFor="environment-name">本机环境名称</label>
              <input id="environment-name" name="name" required maxLength={64} defaultValue={selected?.apiOrigin ? selected.name : undefined}
                disabled={editing || signingOut || !!confirm} autoComplete="off" placeholder="例如 研发团队"/>
              <button type="submit" disabled={editing || signingOut || !!confirm}>保存环境</button>
            </form>
          </details>}
          {account && <p id="organization-help">每个环境连接一个组织。切换组织时，请选择对应的环境或输入该组织的平台地址。</p>}
          {account && <button aria-describedby="organization-help" ref={switchButton} type="button" disabled={signingOut || editing || !!confirm} onClick={() => setConfirm('leave')}>切换环境</button>}
          {account && <button id="platform-sign-out" type="button" disabled={signingOut || editing || !!confirm} onClick={() => void signOut()}>
            {signingOut ? '正在退出…' : identityOnly ? '退出并补充业务地址' : '退出此客户端'}
          </button>}
        </div>}
        {confirm && <fieldset className="environment-confirm" onKeyDown={event => {
          if (event.key === 'Escape') cancelConfirmation();
        }}>
          <legend>{confirm === 'leave' ? '离开当前环境？' : '移除所选环境？'}</legend>
          <p>{confirm === 'leave' ? '未发送的草稿和附件选择会清空。已记住的登录将保留，云端任务继续运行。'
            : '将删除此环境在本机的连接设置和登录记录，云端数据不会删除。'}</p>
          <button type="button" autoFocus onClick={cancelConfirmation}>取消</button>
          <button type="button" onClick={() => void editEnvironment(confirm)}>{confirm === 'leave' ? '确认切换' : '确认移除'}</button>
        </fieldset>}
        {notice && <p role="status">{notice}</p>}
        {showWorkspace && <a className="workbench-link" href="#workbench-title"
          onClick={event => { event.preventDefault(); document.getElementById('workbench-title')?.focus(); }}>前往工作台</a>}
      </section>
      {runtime?.updateChannel && <DesktopUpdates channel={runtime.updateChannel} recovery={runtime.updateRecovery} />}
      {showWorkspace && <Workbench key={JSON.stringify([connection?.origin, login.account.issuer, login.account.subject])} subject={login.account.subject} platform={connection?.origin ?? ''} />}
      <LocalReportReader key={JSON.stringify([connection?.origin,account?.subject])}/>
      <section className="build" aria-labelledby="build-title">
        <div className="section-heading"><h2 id="build-title">关于此构建</h2><span>来自当前应用的真实信息</span></div>
        <div aria-live="polite">
          {failed ? <div role="alert" className="error">无法读取桌面运行信息。<button onClick={() => void readRuntime()}>重试</button></div> : runtime ? <>
            <dl className="summary">
              <div><dt>客户端版本</dt><dd>{runtime.appVersion}</dd></div>
              <div><dt>当前系统</dt><dd>{runtime.platform} / {runtime.arch}</dd></div>
              <div><dt>构建形式</dt><dd>{channel ? channel[1] : runtime.isPackaged ? '内部验收包' : '源码运行'}</dd></div>
            </dl>
            {!DESKTOP_TELEMETRY.automaticUsageReports && !DESKTOP_TELEMETRY.automaticCrashUploads &&
              <p>客户端默认关闭使用统计和崩溃报告上传。可在运行详情中预览诊断包，再自行保存到本机。</p>}
            <details>
              <summary>查看源码与运行时标识</summary>
              <dl className="technical">
                <div><dt>源码提交</dt><dd>{runtime.sourceCommit}</dd></div>
                <div><dt>工作区</dt><dd>{runtime.sourceDirty ? '含未提交修改' : '无未提交修改'}</dd></div>
                <div><dt>构建输入 SHA-256</dt><dd>{runtime.sourceInputHash}</dd></div>
                <div><dt>Electron / Chromium</dt><dd>{runtime.electron} / {runtime.chrome}</dd></div>
                <div><dt>Node.js（主进程）</dt><dd>{runtime.node}</dd></div>
              </dl>
            </details>
          </> : <p className="loading" role="status">正在读取桌面运行信息…</p>}
        </div>
      </section>
    </main>
  );
}

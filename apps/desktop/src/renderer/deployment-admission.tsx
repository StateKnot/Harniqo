import { useEffect, useRef, useState } from 'react';
import type { DeploymentAdmission, HarnessDeployment, ListedDeployment } from '../shared/interface';

type Change = { mode: DeploymentAdmission['mode']; revision: number; key: string; connectReleaseId?: string };
type State = { id: string; busy: boolean; blockSubmit: boolean; eligibilityUnknown?: boolean; admission?: DeploymentAdmission;
  issue?: string; notice?: string; pending?: Change };

const unavailable = () => ({ ok: false, error: 'business_unavailable' } as const);
const issueText: Record<string, string> = {
  admission_unavailable: '此部署未提供接单管理接口。',
  access_denied: '当前账号没有接单管理权限。',
  sign_in_required: '请重新登录后读取接单策略。',
  business_unavailable: '暂时无法读取接单策略。',
  invalid_workbench_response: '平台返回的接单策略无法读取。',
  idempotency_conflict: '此变更编号与平台记录冲突。',
  configuration_option_unavailable: '确认时连接已失效，请核对提供方和执行节点，刷新运行状态后再试。',
  capability_unsupported: '此版本不满足项目的必需能力，请核对部署要求。',
  user_action_required: '请点击接单管理按钮进行变更。',
};

type ManagementSelection = { projectId: string; updated: (admission: DeploymentAdmission) => void; lost: () => void; changed: () => void };
export function useDeploymentAdmission(id: string | undefined, onDirectory?: (directory: {deployments: ListedDeployment[]; legacyDirectory?: true}) => void, management?: ManagementSelection) {
  const projectId = management?.projectId;
  const [state, setState] = useState<State>();
  const sequence = useRef(0);
  const writing = useRef(false);
  useEffect(() => {
    const ticket = ++sequence.current;
    writing.current = false;
    if (id) {
      setState({ id, busy: true, blockSubmit: false });
      void window.harniqo.readDeploymentAdmission(id, projectId).catch(unavailable).then(result => {
        if (sequence.current !== ticket) return;
        if (result.ok) management?.updated(result.admission);
        else if (management && (result.error === 'access_denied' || result.error === 'admission_unavailable')) {
          management.lost();
          return;
        }
        setState(result.ok ? { id, busy: false, admission: result.admission, blockSubmit: result.admission.mode === 'draining' }
          : { id, busy: false, issue: result.error, blockSubmit: false });
      });
    }
    return () => { sequence.current++; };
  }, [id, projectId]);
  const selected = id && state?.id === id ? state : undefined;

  async function synchronize(command?: Change) {
    if (!id || !selected || writing.current || selected.busy) return;
    writing.current = true;
    const ticket = ++sequence.current;
    setState({ ...selected, busy: true, blockSubmit: !!command || selected.blockSubmit });
    const result = command ? await window.harniqo.setDeploymentAdmission(id, command.mode, command.revision, command.key, projectId, command.connectReleaseId)
      .catch(unavailable) : undefined;
    if (sequence.current !== ticket) return;
    // The PUT receipt can be replayed after another operator has changed the policy.
    // Fetch current mode and effective catalog eligibility before offering a new action.
    const [policy, catalog] = await Promise.all([
      window.harniqo.readDeploymentAdmission(id, projectId).catch(unavailable),
      management ? undefined : window.harniqo.listHarnessDeployments().catch(unavailable),
    ]);
    if (sequence.current !== ticket) return;
    writing.current = false;
    if (command) management?.changed();
    if (policy.ok) management?.updated(policy.admission);
    else if (management && (policy.error === 'access_denied' || policy.error === 'admission_unavailable')) {
      management.lost();
      return;
    }
    const target = catalog?.ok ? catalog.deployments.find(item => item.id === id) : undefined;
    if (catalog?.ok) onDirectory?.(catalog);
    const mode = policy.ok ? policy.admission.mode : undefined;
    const next: State = { id, busy: false, eligibilityUnknown: target?.canSubmit === undefined,
      blockSubmit: mode === 'draining' || target?.canSubmit === false
        || (target?.canSubmit === undefined && (!!command || selected.blockSubmit)),
      ...(policy.ok ? { admission: policy.admission } : { issue: policy.error }) };
    if (!target && catalog?.ok) {
      next.blockSubmit = true;
      next.issue = 'deployment_changed';
      delete next.admission;
    }
    if (command && result && !result.ok) {
      if (result.error === 'admission_revision_changed') {
        next.notice = policy.ok ? '其他操作已更新接单策略，已读取当前状态。' : '接单策略已变化，请刷新后继续。';
      } else if (result.error === 'business_unavailable' || result.error === 'invalid_workbench_response') {
        next.notice = '变更回执未确认。';
        if (!policy.ok || (policy.admission.canManage && policy.admission.mode !== command.mode && policy.admission.revision === command.revision)) {
          next.pending = command;
          next.blockSubmit = true;
        }
      } else {
        next.issue = result.error;
      }
    }
    if (!command && selected.pending) {
      if (!policy.ok || (policy.admission.canManage && mode !== selected.pending.mode && policy.admission.revision === selected.pending.revision)) {
        next.pending = selected.pending;
        next.notice = '上次变更回执未确认。';
        next.blockSubmit = true;
      }
    }
    setState(next);
  }

  function change() {
    if (!selected?.admission?.canManage || selected.admission.connectionPending || selected.pending?.connectReleaseId) return;
    const { revision, mode } = selected.admission;
    const command = selected.pending ?? { mode: mode === 'accepting' ? 'draining' : 'accepting', revision, key: window.crypto.randomUUID() };
    void synchronize(command);
  }
  function connect(connectReleaseId:string) {
    if (!management || !selected?.admission?.canManage || !selected.admission.connectionPending) return;
    const {revision}=selected.admission;
    if (selected.pending && (selected.pending.connectReleaseId!==connectReleaseId || selected.pending.revision!==revision)) return;
    void synchronize(selected.pending ?? {mode:'accepting',revision,key:window.crypto.randomUUID(),connectReleaseId});
  }
  return { selected, change, connect, refresh: () => void synchronize() };
}

export function AdmissionControls({ deployment, control, disabled, stale }: {
  deployment?: HarnessDeployment; stale?: boolean; control: ReturnType<typeof useDeploymentAdmission>; disabled: boolean;
}) {
  const { selected } = control;
  const policy = selected?.admission;
  const eligible = selected?.eligibilityUnknown ? undefined : deployment?.canSubmit;
  const effective = selected?.busy && selected.blockSubmit ? '正在确认' : policy?.mode === 'draining' || eligible === false
    ? '暂不可下发' : eligible === true ? '可以下发' : '未知';
  return <div className="workbench-admission">
    <dl className="admission-facts">
      {policy && <div><dt>接单策略</dt><dd>{policy.mode === 'draining' ? '暂停接单' : '允许接单'}</dd></div>}
      {deployment && <div><dt>当前账号下发状态</dt><dd>{effective}</dd></div>}
    </dl>
    {selected?.notice && <p role="status">{selected.notice}</p>}
    {selected?.issue && <p role="status">{issueText[selected.issue] ?? '无法确认部署的接单状态。'}</p>}
    {selected?.busy && <p role="status">正在核对平台状态…</p>}
    {deployment && policy?.connectionPending && <p role="status">{policy.canManage
      ? '待接入。请到「部署与管理 → 项目部署管理」核对外部服务并确认接入。'
      : '外部服务尚待项目维护者确认接入。'}</p>}
    {policy?.canManage && !policy.connectionPending && <button type="button" disabled={disabled || stale || selected?.busy} onClick={control.change}>
      {selected?.pending ? '重新确认上次变更' : policy.mode === 'accepting' ? '排空接单' : '恢复接单'}</button>}
    <button type="button" disabled={disabled || !selected || selected.busy} onClick={control.refresh}>{deployment ? '刷新接单状态' : '刷新运行状态'}</button>
  </div>;
}

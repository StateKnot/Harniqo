import { useEffect, useState } from 'react';
import type { HarnessRun, RunIdentity } from '../shared/interface';

const recovery = {
  new: '新建原生会话',
  native_resume: '沿用原生会话',
  checkpoint_resume: '从检查点恢复',
  connection_replay: '重新连接并回放',
};

function IdentityFields({ identity }: { identity: RunIdentity }) {
  const { native, nativeRunId } = identity;
  return <>
    <p>{native && nativeRunId ? recovery[native.recovery] : '未取得原生运行回执，无法确认是否已开始执行。'}</p>
    <dl>
      <dt>平台会话</dt><dd><bdi>{identity.sessionId}</bdi></dd>
      <dt>执行尝试</dt><dd><bdi>{identity.attemptId ?? '暂无记录'}</bdi></dd>
      <dt>工作区</dt><dd><bdi>{identity.workspaceId}</bdi></dd>
      <dt>输入快照</dt><dd><bdi>{identity.inputSnapshotId}</bdi></dd>
      {native && <>
        <dt>{nativeRunId ? '原生会话' : '已分配的原生会话'}</dt><dd><bdi>{native.sessionId}</bdi></dd>
        <dt>原生运行</dt><dd><bdi>{nativeRunId ?? '未确认'}</bdi></dd>
        <dt>Harness 版本编号</dt><dd><bdi>{native.harnessReleaseId}</bdi></dd>
        <dt>运行实例</dt><dd><bdi>{native.runtimeInstanceId}</bdi>（第 {native.generation} 代）</dd>
      </>}
    </dl>
  </>;
}

function Receipt({ runId }: { runId: string }) {
  const [receipt, setReceipt] = useState<RunIdentity | null>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let current = true;
    void window.harniqo.readHarnessRun(runId, 'identity')
      .catch(() => ({ ok:false, error:'business_unavailable' }) as const)
      .then(result => {
        if (!current) return;
        if (!result.ok) setError(result.error);
        else setReceipt(result.run.identity ?? null);
      });
    return () => { current = false; };
  }, [runId]);
  if (error) return <p role="alert">{error === 'access_denied' || error === 'sign_in_required'
    ? '当前账号无法查看运行身份。' : '未能读取运行身份。'}</p>;
  if (receipt === undefined) return <p role="status">正在读取运行身份…</p>;
  return receipt ? <IdentityFields identity={receipt} /> : <p>平台未提供运行身份记录。</p>;
}

export function ExecutionIdentity({ run }: { run: HarnessRun }) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  return <details className="workbench-run-id execution-identity" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>会话与执行身份</summary>
    {open && (run.identity?.nativeRunId ? <IdentityFields identity={run.identity} /> : <>
      <Receipt key={run.id + '/' + run.revision + '/' + attempt} runId={run.id} />
      <button type="button" onClick={() => setAttempt(value => value + 1)}>刷新运行身份</button>
    </>)}
  </details>;
}

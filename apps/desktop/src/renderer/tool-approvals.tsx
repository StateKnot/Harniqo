import { useEffect, useRef, useState } from 'react';
import { useProjectInteractions } from './project-interactions';
import type { ToolApproval } from '../shared/interface';
import { useInboxPages } from './pending-navigation';
import { PageButtons } from './directory-pages';

const status = {
  waiting: '等待决定', accepted: '平台已接收，等待执行端确认', received: '执行端已接收决定',
  unconfirmed: '已发出，执行端接收情况未确认', invalidated: '请求已失效',
};

function approvalKey(item: ToolApproval) {
  return [item.projectId,item.runId,item.attemptId,item.runtimeId,item.id,item.digest].join('/');
}

export function ToolApprovals({ waiting, openTask }: { waiting: boolean; openTask?: (id: string) => void }) {
  const {pages,search,advance,candidateFor,cursor} = useInboxPages('waiting_approval');
  const [items, setItems] = useState<ToolApproval[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const [issue, setIssue] = useState(false);
  const { notice, setNotice, sending, setSending, busy, uncertain, reconcile, conflict, setConflict } = useProjectInteractions().approval;

  useEffect(() => {
    if (sending) return;
    let active = true;
    let timer: number;
    async function read() {
      const result = await window.harniqo.listApprovals(cursor ?? undefined).catch(() => undefined);
      if (!active || busy.current || advance(result)) return;
      reconcile(result, approvalKey, '该请求仍在等待审批。请核对执行尝试和操作内容后再决定。');
      setIssue(!result?.ok);
      setItems(result?.ok ? result.items : []);
      setNext(result?.ok ? result.nextCursor : null);
      setNow(Date.now());
      const live = result?.ok && result.items.some(a => ['waiting', 'accepted', 'unconfirmed'].includes(a.delivery));
      timer = window.setTimeout(read, waiting || live ? 1500 : 6000);
    }
    void read();
    return () => { active = false; window.clearTimeout(timer); };
  }, [pages.key, waiting, sending, search]);

  useEffect(() => {
    if (!items.some(a => a.delivery === 'waiting')) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [items]);

  const heading=useRef<HTMLHeadingElement>(null);
  async function decide(item: ToolApproval, decision: 'allow' | 'deny') {
    if (busy.current || Date.parse(item.expiresAt) <= Date.now()) return;
    busy.current = true;
    heading.current?.focus();
    setSending(true);
    setConflict(undefined);
    uncertain.current = undefined;
    setNotice('正在提交决定…');
    const response = await window.harniqo.respondApproval(item.id, item.digest, decision).catch(() => undefined);
    const denied = !response?.ok && response?.error === 'access_denied';
    const signedOut = !response?.ok && response?.error === 'sign_in_required';
    if (!response?.ok && response?.error === 'approval_expired') {
      setConflict({ id: item.id, digest: item.digest, attemptId: item.attemptId });
    } else if (!response?.ok && !denied && !signedOut) {
      uncertain.current = approvalKey(item);
    }
    setNotice(response?.ok ? '平台已接收决定。文件发布结果请查看运行产物。'
      : denied ? '当前账号无权审批，已清除该项目的审批请求。'
      : signedOut ? '登录已失效，请重新登录。'
      : response?.error === 'approval_expired' ? '该请求已过期或已被处理，请查看最新审批记录。'
      : '未能确认提交结果，请查看最新审批记录。');
    setItems(previous => signedOut ? [] : previous.filter(a => denied ? a.projectId !== item.projectId : a.id !== item.id));
    if (denied || signedOut) setNext(null);
    busy.current = false;
    setSending(false);
    pages.reload();
  }

  if (!issue && !items.length && !notice && !waiting && !pages.cursor) return null;
  if (search && !sending) return null;
  // Only attribute a decision to an exact request still visible to this account.
  const resolved = conflict && items.find(a => a.id === conflict.id && a.digest === conflict.digest
    && a.attemptId === conflict.attemptId && a.delivery !== 'waiting' && a.delivery !== 'invalidated');
  return <section className="tool-approvals" aria-label="工具审批">
    <div className="workbench-heading"><h3 ref={heading} tabIndex={-1}>工具审批</h3>
      <button type="button" disabled={sending} onClick={pages.reload}>刷新审批</button></div>
    {issue && <p role="alert">暂时无法读取工具审批，将自动重试。</p>}
    {notice && <p role="status">{resolved?.decision
      ? '本次提交未生效，已有决定为「' + (resolved.decision === 'allow' ? '允许一次' : '拒绝') + '」。' + status[resolved.delivery] + '。'
      : notice}</p>}
    {!issue && !items.length && waiting && <p>任务正在等待审批。此账号暂无可处理的请求，请由项目审批员或维护者处理。</p>}
    {items.map(item => {
      const seconds = Math.ceil((Date.parse(item.expiresAt) - now) / 1000);
      const pending = item.delivery === 'waiting';
      return <article key={item.id} tabIndex={-1} data-task-run={item.runId} data-attempt={item.attemptId} data-deadline={Date.parse(item.expiresAt)}
        data-pending-state={pending && seconds > 0 ? 'waiting_approval' : undefined}>
        {candidateFor(item)}
        <strong>{pending ? seconds > 0 ? '待审批 · 剩余 ' + seconds + ' 秒' : '已过期'
          : (item.decision === 'allow' ? '允许一次 · ' : item.decision === 'deny' ? '已拒绝 · ' : '') + status[item.delivery]}</strong>
        <p><bdi>{item.summary}</bdi></p>
        <div>运行 <bdi>{item.runId}</bdi> · 项目 <bdi>{item.projectId}</bdi></div>
        {openTask && (item.delivery === 'invalidated' || (pending && seconds <= 0)) && <div>
          <p>此请求已无法审批。若任务仍在等待，有权限的成员可在任务详情中取消运行。</p>
          <button type="button" onClick={() => openTask(item.runId)}>查看对应任务</button>
        </div>}
        <details><summary>查看执行身份和参数摘要</summary>
          <p>工具 harniqo_write_output · 实例 {item.runtimeId}</p>
          <p>执行尝试 {item.attemptId} · 参数 SHA-256 {item.digest}</p>
          <p>截止时间 {new Date(item.expiresAt).toLocaleString()}</p>
        </details>
        {item.decidedBy && item.decidedAt && <p>审批人 {item.decidedBy} · {new Date(item.decidedAt).toLocaleString()}</p>}
        {pending && seconds > 0 && <div className="workbench-history-pages">
          <button type="button" disabled={sending} onClick={() => void decide(item, 'deny')}>拒绝</button>
          <button type="button" disabled={sending} onClick={() => void decide(item, 'allow')}>仅允许本次写入</button>
        </div>}
      </article>;
    })}
    {!sending && <PageButtons pages={pages} next={next} />}
  </section>;
}

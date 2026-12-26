import { useEffect, useRef, useState } from 'react';
import { useProjectInteractions, type AnswerDraft } from './project-interactions';
import type { WorkQuestion } from '../shared/interface';
import { useInboxPages } from './pending-navigation';
import { PageButtons } from './directory-pages';

const status = {
  waiting: '等待回答', accepted: '平台已接收，等待执行端确认', received: '执行端已接收回答',
  unconfirmed: '回答已发出，执行端接收情况未确认', invalidated: '问题已失效',
};

function draftKey(item: WorkQuestion) {
  return [item.projectId, item.runId, item.attemptId, item.id, item.questionId].join('/');
}

export function QuestionInbox({ waiting }: { waiting: boolean }) {
  const { drafts, setDrafts, answer: { notice, setNotice, sending, setSending, busy, uncertain, reconcile } } = useProjectInteractions();
  const {pages,search,advance,candidateFor,cursor} = useInboxPages('waiting_input');
  const [items, setItems] = useState<WorkQuestion[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [issue, setIssue] = useState(false);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (sending) return;
    let active = true;
    let timer: number;
    async function read() {
      const result = await window.harniqo.listQuestions(cursor ?? undefined).catch(() => undefined);
      if (!active || busy.current || advance(result)) return;
      reconcile(result, draftKey, '问题仍在等待回答，已保留草稿。请确认后再提交。');
      setIssue(!result?.ok);
      setItems(result?.ok ? result.items : []);
      setNext(result?.ok ? result.nextCursor : null);
      const time = Date.now();
      setNow(time);
      setDrafts(current => {
        if (result && !result.ok && ['access_denied', 'sign_in_required'].includes(result.error)) return {};
        return Object.fromEntries(Object.entries(current).filter(([id, draft]) => draft.deadline > time
          && !(result?.ok && result.items.some(q => q.delivery !== 'waiting' && draftKey(q) === id))));
      });
      const live = result?.ok && result.items.some(q => ['waiting', 'accepted', 'unconfirmed'].includes(q.delivery));
      timer = window.setTimeout(read, waiting || live ? 1500 : 6000);
    }
    void read();
    return () => { active = false; window.clearTimeout(timer); };
  }, [pages.key, waiting, sending, search]);

  useEffect(() => {
    if (!items.some(q => q.delivery === 'waiting')) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [items]);

  const heading=useRef<HTMLHeadingElement>(null);
  async function submit(item: WorkQuestion, draft: AnswerDraft) {
    if (busy.current || !draft.key || Date.parse(item.expiresAt) <= Date.now()) return;
    busy.current = true;
    heading.current?.focus();
    setSending(true);
    uncertain.current = undefined;
    setNotice('正在提交回答…');
    const value = item.multiple ? draft.selected : draft.text;
    const result = await window.harniqo.answerQuestion(item.id, item.questionId, value, draft.reason, draft.key)
      .catch(() => undefined);
    if (!result?.ok && (result?.error === 'access_denied' || result?.error === 'sign_in_required')) {
      const signedOut = result.error === 'sign_in_required';
      setItems(previous => signedOut ? [] : previous.filter(q => q.projectId !== item.projectId));
      setDrafts(previous => signedOut ? {} : Object.fromEntries(Object.entries(previous)
        .filter(([scope]) => !scope.startsWith(item.projectId + '/'))));
      setNext(null);
    } else if (result?.ok || result?.error === 'input_expired') {
      setItems(previous => previous.filter(q => q.id !== item.id));
      setDrafts(previous => {
        const remaining = { ...previous };
        delete remaining[draftKey(item)];
        return remaining;
      });
    } else if (result?.error !== 'invalid_input') {
      // Keep the draft and its key, but retire the old action until a fresh
      // authorized read confirms it still belongs to this attempt.
      uncertain.current = draftKey(item);
      setItems(previous => previous.filter(q => q.id !== item.id));
    }
    setNotice(result?.ok ? '平台已接收回答。'
      : result?.error === 'access_denied' ? '当前账号无权回答，已清除该项目的问题与回答草稿。'
      : result?.error === 'sign_in_required' ? '登录已失效，请重新登录。'
      : result?.error === 'input_expired' ? '该问题已失效或不可访问，请查看最新提问。'
      : result?.error === 'invalid_input' ? '请检查回答和接管理由，移除不可见控制字符。'
      : '未确认提交结果，已保留草稿。问题仍有效时可重试。');
    busy.current = false;
    setSending(false);
    pages.reload();
  }

  if (!items.length && !waiting && !issue && !notice && !pages.cursor) return null;
  if (search && !sending) return null;
  return <section className="tool-approvals" aria-label="运行提问">
    <div className="workbench-heading"><h3 ref={heading} tabIndex={-1}>运行提问</h3>
      <button type="button" disabled={sending} onClick={pages.reload}>刷新问题</button></div>
    {issue && <p role="alert">暂时无法读取问题，将自动重试。</p>}
    {notice && <p role="status">{notice}</p>}
    {!issue && waiting && !items.length && <p>任务正在等待输入。当前页暂无可回答的问题。</p>}
    {items.map(item => {
      const seconds = Math.ceil((Date.parse(item.expiresAt) - now) / 1000);
      const pending = item.delivery === 'waiting';
      const scope = draftKey(item);
      const draft = drafts[scope] ?? { text: '', reason: '', selected: [], key: '', deadline: Date.parse(item.expiresAt) };
      const edit = (change: Partial<AnswerDraft>) => {
        const updated = { ...draft, ...change, key: crypto.randomUUID() };
        setDrafts(current => ({ ...current, [scope]: updated }));
      };
      const ready = (item.multiple ? draft.selected.length > 0 : !!draft.text.trim()) && (!item.takeover || !!draft.reason.trim());
      return <article key={scope} tabIndex={-1} data-task-run={item.runId} data-attempt={item.attemptId} data-deadline={Date.parse(item.expiresAt)}
        data-pending-state={pending && seconds > 0 ? 'waiting_input' : undefined}>
        {candidateFor(item)}
        <strong>{pending ? seconds > 0 ? '等待回答 · 剩余 ' + seconds + ' 秒' : '已过期' : status[item.delivery]}</strong>
        <p><bdi>{item.prompt}</bdi></p>
        <div>运行 {item.runId} · 项目 {item.projectId}</div>
        <details><summary>查看执行尝试和截止时间</summary>
          <p>执行尝试 {item.attemptId} · 截止时间 {new Date(item.expiresAt).toLocaleString()}</p>
        </details>
        {item.respondedBy && <p>回答人 {item.respondedBy}{item.respondedAt && ` · ${new Date(item.respondedAt).toLocaleString()}`}</p>}
        {pending && seconds > 0 && <fieldset className="question-answer" disabled={sending}>
          <legend>{item.choices.length ? item.multiple ? '可多选' : '请选择一项' : '文字回答'} · 仅使用本次运行已有的附件</legend>
          {item.choices.length ? item.choices.map(choice => <label key={choice}>
            <input type={item.multiple ? 'checkbox' : 'radio'} name={scope}
              checked={item.multiple ? draft.selected.includes(choice) : draft.text === choice}
              onChange={event => edit(item.multiple ? { selected: event.currentTarget.checked
                ? [...draft.selected, choice] : draft.selected.filter(v => v !== choice) } : { text: choice })} />
            <bdi>{choice}</bdi></label>) :
            <textarea rows={3} aria-label="回答内容" maxLength={8192} value={draft.text} onChange={e => edit({ text: e.currentTarget.value })} />}
          {item.takeover && <label>你正在代答他人的任务，接管理由将记入审计
            <textarea rows={2} aria-label="接管理由" maxLength={512} value={draft.reason} onChange={e => edit({ reason: e.currentTarget.value })} />
          </label>}
          <button type="button" disabled={!ready || sending} onClick={() => void submit(item, draft)}>
            {item.takeover ? '接管并回答' : '提交回答'}</button>
        </fieldset>}
      </article>;
    })}
    {!sending && <PageButtons pages={pages} next={next} />}
  </section>;
}

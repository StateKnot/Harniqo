import { createHash } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import { SmokeFailure } from './policy';

type Fixture = { tag: string; source?: {id:string; sha256:string}; targets: Record<'hermes' | 'openclaw' | 'opencode', string> };

// Runs in the installed renderer. Use only the visible controls and the
// saved snapshot. Only the controlled reuse drill uses response markers.
type Step = 'OPEN' | 'LAUNCH' | 'READ' | 'PREVIEW' | 'SAVE' | 'START' | 'CHOICE' | 'PUBLISH' | 'REVISION' | 'EXPORT' | 'RERUN';

async function exercise({ targets, source }: Fixture, prompt: string, action: Step, expected?: string) {
  let step: string = action;
  const wait = async <T>(read: () => T, ms = 18000) => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      const value = read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 125));
    }
    throw new Error();
  };
  const all = (scope: ParentNode, selector: string) => Array.from(scope.querySelectorAll<HTMLElement>(selector));
  const click = async (scope: ParentNode, label: string) => {
    const button = await wait(() => all(scope, 'button:enabled').find(b => b.textContent?.trim() === label));
    if (!navigator.userActivation.isActive) throw new Error();
    button.click();
  };
  const set = (control: HTMLElement, value: string) => {
    if (control.matches(':disabled')) throw new Error();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, value);
    control.dispatchEvent(new Event(control.matches('select') ? 'change' : 'input', { bubbles: true }));
  };
  try {
    const form = await wait(() => document.querySelector<HTMLDetailsElement>('details.comparison'));
    if (action === 'PREVIEW') {
      set(document.querySelector('#harness-input')!, prompt);
      if (!form.open) form.querySelector('summary')!.click();
      const draft = await wait(() => form.querySelector('fieldset:enabled'));
      for (const name of ['OpenCode', 'OpenClaw']) {
        const option = all(draft, 'label').find(l => l.textContent?.trim().startsWith(name + ' ·'));
        option!.querySelector<HTMLInputElement>('input:enabled:not(:checked)')!.click();
      }
      const [mode, limit] = all(draft, 'select');
      set(mode!, 'configuration');
      set(limit!, '3');
      await click(draft, '预览条件与预算');
      await wait(() => form.querySelector('[aria-label="对比快照"]'));
      return {};
    }
    if (action === 'OPEN') {
      if (!form.open) form.querySelector('summary')!.click();
      await click(form, '查看项目对比');
      const entries = await wait(() => {
        const rows = all(form, '.comparison-history button:enabled');
        return rows.length ? rows : undefined;
      });
      // The isolated project must contain exactly one comparison. Recheck
      // the full prompt, deployment IDs, saved ID and digest before starting.
      if (entries.length !== 1 || !entries[0]!.querySelector('bdi') || !navigator.userActivation.isActive) throw new Error();
      entries[0]!.click();
    }
    const plan = await wait(() => form.querySelector('[aria-label="对比快照"]'));
    const pins = all(plan, 'article pre').map(pre => JSON.parse(pre.textContent!) as {
      harness: keyof Fixture['targets']; deployment_id: string; session_id: string;
    });
    if (pins.length !== 3 || plan.querySelector('.comparison-prompt')?.textContent !== prompt
      || !plan.textContent?.includes('计划并发 3') || !Object.entries(targets).every(([kind, id]) =>
        pins.some(p => p.harness === kind && p.deployment_id === id))) throw new Error();
    const manifest = JSON.parse(plan.querySelector(':scope > details pre')!.textContent!) as {
      snapshot_sha256:string; input_sha256:string; files:unknown[];
    };
    const sha = manifest.snapshot_sha256;
    if (!/^[a-f0-9]{64}$/.test(sha) || manifest.files.length || !plan.textContent?.includes('比较完整配置组合') ||
        !plan.textContent.includes('沿用部署审批策略') || !plan.textContent.includes('模型名称可能是网关路由') ||
        all(plan, '[aria-label="候选计划条件"] tbody tr').length !== 3) throw new Error();
    const saved = () => all(form, 'p[role="status"]').find(p => p.textContent?.startsWith('已保存的对比 · '))?.textContent?.split(' · ')[1];
    if (action === 'SAVE') {
      await click(form, '保存对比');
      const original = await wait(saved);
      await wait(() => all(form, 'button:enabled').some(b => b.textContent === '开始对比'));
      const frozen = form.querySelector('[aria-label="对比快照"] > details pre');
      if (!frozen || JSON.parse(frozen.textContent!).snapshot_sha256 !== sha) throw new Error();
      return { original, sha };
    }
    const original = saved();
    if (source) {
      if (source.id !== original || source.sha256 !== sha) throw new Error();
      if (action === 'OPEN') return {original,sha};
      if (action === 'LAUNCH') {
        await click(form,'开始对比');
        await wait(() => all(form,'.comparison-execution > .comparison-grid > article').length === 3);
        return {original,sha};
      }
      if (action !== 'READ') throw new Error();
      const cards = await wait(() => {
        const items = all(form,'.comparison-execution > .comparison-grid > article');
        return items.length === 3 && items.every(item => item.querySelector(':scope > strong')?.textContent?.endsWith('执行结束')
          && item.textContent?.includes('指令和附件一致 · ' + manifest.input_sha256.slice(0,12))
          && item.querySelector('.comparison-reply') && !item.querySelector('[role="alert"]')) ? items : undefined;
      });
      const rows = cards.map((card,i) => {
        const run = all(card,'p').find(el=>el.textContent?.startsWith('运行 '))?.querySelector('bdi')?.textContent;
        const reply = card.querySelector('.comparison-reply')!.textContent;
        if (!run || !reply || !card.getClientRects().length) throw new Error();
        return {harness:pins[i]!.harness,run,reply};
      });
      if (new Set(rows.map(row=>row.run)).size !== 3) throw new Error();
      return {original,sha,rows};
    }
    if (!original || original !== expected) throw new Error();
    const results = async (turn: number) => {
      step = 'REPLIES_' + turn;
      const cards = await wait(() => {
        const items = all(form, '.comparison-execution > .comparison-grid > article');
        return items.length === 3 && items.every((item, i) =>
          item.textContent?.includes('指令和附件一致') && item.textContent.includes('执行结束')
          && item.querySelector('.comparison-reply')?.textContent === 'done-' + pins[i]!.harness + '-' + prompt + '-' + turn
        ) ? items : undefined;
      }, 130000);
      step = 'METRICS_' + turn;
      const winner = cards[pins.findIndex(p => p.harness === 'opencode')]!;
      await wait(() => winner.querySelector('.comparison-metrics')?.textContent?.includes('总计 127 ·'));
      return winner;
    };
    if (action === 'START') {
      await click(form, '开始对比');
      await results(1);
      return {};
    }
    const reuse = form.querySelector('.comparison-reuse')!;
    const field = (title: string) => wait(() => all(reuse, 'fieldset:enabled')
      .find(f => f.querySelector('legend')?.textContent === title));
    if (action === 'CHOICE') {
      const winner = await results(1);
      step = action;
      const review = winner.querySelector('.comparison-editor')!;
      review.querySelector('summary')!.click();
      set(review.querySelector('input')!, prompt);
      set(review.querySelector('textarea')!, '已核对候选回复与总用量');
      await click(review, '选择此候选');
      await wait(() => review.textContent?.includes('已保存本次选择。'));
      reuse.querySelector('summary')!.click();
      await field('发布项目预设');
      return {};
    }
    if (action === 'PUBLISH' || action === 'REVISION') {
      const preset = await field('发布项目预设');
      const [config, parent] = all(preset, 'select');
      if (action === 'PUBLISH') {
        set(config!, pins.find(p => p.harness === 'opencode')!.session_id);
        set(preset.querySelector('input')!, prompt);
      } else {
        const version = all(parent!, 'option').find(o => o.textContent === prompt + ' · 从 v1 发布新版');
        set(parent!, (version as HTMLOptionElement).value);
        set(config!, pins.find(p => p.harness === 'openclaw')!.session_id);
      }
      await click(preset, '发布预设');
      const label = action === 'PUBLISH' ? 'v1 · OpenCode' : 'v2 · OpenClaw';
      await wait(() => reuse.textContent?.includes('已发布项目预设 ' + prompt + ' · ' + label));
      return {};
    }
    if (action === 'EXPORT') {
      await click(reuse, '导出结果摘要');
      await wait(() => reuse.textContent?.includes('已保存对比结果摘要。'), 155000);
      return {};
    }
    const again = await field('按原快照重跑');
    again.querySelector<HTMLInputElement>('input:not(:checked)')!.click();
    await click(again, '新建并重跑');
    const rerun = await wait(() => form.textContent?.includes('已提交重跑 · 对比 ' + original + ' · 原快照 ')
      && saved() !== original ? saved() : undefined);
    await results(2);
    return { original, rerun };
  } catch {
    return { error: step };
  }
}

export async function inspectComparison(window: BrowserWindow, fixture: Fixture) {
  // Each write needs its own user gesture, especially after the native runs
  // and save dialog. Never retry a write if its acknowledgement is missing.
  let original: string | undefined;
  const code = fixture.tag.startsWith('code-');
  const prompt = code ? '只返回 Python 3 源码，定义函数 compact(values)，返回只移除连续重复整数的新列表。保留不相邻的重复值，不修改输入，空列表返回空列表。不要使用 Markdown。' : 'M505-' + fixture.tag;
  const steps: Step[] = fixture.tag === 'code-save' ? ['PREVIEW','SAVE'] :
    fixture.tag === 'code-start' ? ['OPEN','LAUNCH'] :
    fixture.tag === 'code-read' ? ['OPEN','READ'] :
    ['PREVIEW', 'SAVE', 'START', 'CHOICE', 'PUBLISH', 'REVISION', 'EXPORT', 'RERUN'];
  for (const action of steps) {
    const args = JSON.stringify([fixture, prompt, action, original]);
    const result: Awaited<ReturnType<typeof exercise>> = await window.webContents.executeJavaScript(
      '(' + exercise.toString() + ')(...' + args + ')', true);
    if (result.error) throw new SmokeFailure('HARNESS_COMPARISON_' + result.error);
    if (code && result.original && result.sha && action !== 'OPEN') {
      const rows = result.rows?.map(({harness,run,reply})=>({
        harness,run,sha256:createHash('sha256').update(reply).digest('hex'),
      }));
      return { compact: { phase:fixture.tag.slice(5), id:result.original, sha:result.sha, ...(rows && {rows}) } };
    }
    if (action === 'SAVE') original = result.original;
    if (original && result.rerun) return { original, rerun: result.rerun };
  }
  throw new SmokeFailure('HARNESS_COMPARISON_MISSING_RECEIPT');
}

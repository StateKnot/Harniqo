import type { BrowserWindow } from 'electron';
import { SmokeFailure } from './policy';

type Fixture = { tag: string; targets: Record<'hermes' | 'openclaw' | 'opencode', string> };

// Runs in the installed renderer. Use only the visible controls and the
// controlled responder's per-Harness, per-turn markers. No IPC backdoor.
type Step = 'PREVIEW' | 'SAVE' | 'START' | 'CHOICE' | 'PUBLISH' | 'REVISION' | 'EXPORT' | 'RERUN';

async function exercise({ tag, targets }: Fixture, action: Step, expected?: string) {
  let step: string = action;
  const prompt = 'M505-' + tag;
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
    const plan = await wait(() => form.querySelector('[aria-label="对比快照"]'));
    const pins = all(plan, 'article pre').map(pre => JSON.parse(pre.textContent!) as {
      harness: keyof Fixture['targets']; deployment_id: string; session_id: string;
    });
    if (pins.length !== 3 || plan.querySelector('.comparison-prompt')?.textContent !== prompt
      || !plan.textContent?.includes('计划并发 3') || !Object.entries(targets).every(([kind, id]) =>
        pins.some(p => p.harness === kind && p.deployment_id === id))) throw new Error();
    const saved = () => all(form, 'p[role="status"]').find(p => p.textContent?.startsWith('已保存的对比 · '))?.textContent?.split(' · ')[1];
    if (action === 'SAVE') {
      await click(form, '保存对比');
      const original = await wait(saved);
      await wait(() => all(form, 'button:enabled').some(b => b.textContent === '开始对比'));
      return { original };
    }
    const original = saved();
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
  const steps: Step[] = ['PREVIEW', 'SAVE', 'START', 'CHOICE', 'PUBLISH', 'REVISION', 'EXPORT', 'RERUN'];
  for (const action of steps) {
    const args = JSON.stringify([fixture, action, original]);
    const result: Awaited<ReturnType<typeof exercise>> = await window.webContents.executeJavaScript(
      '(' + exercise.toString() + ')(...' + args + ')', true);
    if (result.error) throw new SmokeFailure('HARNESS_COMPARISON_' + result.error);
    if (action === 'SAVE') original = result.original;
    if (original && result.rerun) return { original, rerun: result.rerun };
  }
  throw new SmokeFailure('HARNESS_COMPARISON_MISSING_RECEIPT');
}

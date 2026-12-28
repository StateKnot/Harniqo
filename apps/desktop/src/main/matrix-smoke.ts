import type { BrowserWindow } from 'electron';
import { SmokeFailure } from './policy';
import type { comparisonDrill } from './smoke';

type Fixture = NonNullable<ReturnType<typeof comparisonDrill>>;

// Preflight only. Publish the bundled MIT sample in an empty qualification
// project, then save two unstarted exploratory manifests. No Run is submitted.
type MatrixStep = 'IMPORT' | 'PUBLISH' | 'BASELINE' | 'EXPLORE' | 'SAVE' | 'RECHECK' | 'RESAVE';
async function matrix(targets: Fixture['targets'], action: MatrixStep, source?: string) {
  const wait = async <T>(read: () => T) => {
    const end = performance.now() + 18000;
    while (performance.now() < end) {
      const value = read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error();
  };
  const panel = await wait(() => document.querySelector<HTMLDetailsElement>('details.datasets'));
  const button = (label: string) => Array.from(panel.querySelectorAll('button'))
    .find(b => b.textContent?.trim() === label);
  const click = async (label: string) => {
    const b = await wait(() => button(label)?.matches(':enabled') && button(label));
    if (!navigator.userActivation.isActive || !b) throw new Error();
    b.click();
  };
  const choose = (control: HTMLSelectElement, value: string) => {
    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const sample = 'Harniqo Starter 20 · v1 · 20 项';
  if (action === 'IMPORT') {
    if (!panel.open) panel.querySelector('summary')!.click();
    await wait(() => panel.textContent?.includes('项目还没有已发布的任务集。'));
    if (panel.querySelectorAll(':scope > label > select option').length !== 1) throw new Error();
    await click('载入 20 项示例');
    await click('校验并预览');
    await wait(() => panel.querySelector(':scope > fieldset > section')?.textContent?.includes(sample));
    return;
  }
  if (action === 'PUBLISH') {
    const preview = panel.querySelector(':scope > fieldset > section')!;
    if (!preview.textContent?.includes('许可 · MIT') || preview.querySelectorAll('article option').length !== 20) throw new Error();
    preview.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await click('发布任务集 v1');
    await wait(() => panel.querySelector('.experiment-editor'));
    return;
  }
  const editor = panel.querySelector('.experiment-editor')!;
  if (action === 'BASELINE' || action === 'EXPLORE') {
    const form = editor.querySelector('fieldset')!;
    if (action === 'BASELINE') {
      const options = form.querySelectorAll<HTMLInputElement>(':scope > label > input[type="checkbox"]');
      const candidates = Array.from(options).filter(o => o.parentElement?.textContent?.includes(' · '));
      if (candidates.length !== 3) throw new Error();
      for (const option of candidates) option.click();
    }
    choose(form.querySelector('select')!, action === 'BASELINE' ? 'baseline' : 'exploratory');
    await click('预检实验');
  } else if (action === 'RECHECK') {
    await click('预检固定版本重跑');
  } else {
    const rerun = action === 'RESAVE';
    await click(rerun ? '确认保存重跑实验' : '确认保存实验');
    return await wait(() => {
      const status = editor.querySelector(':scope > p[role="status"]')?.textContent;
      const id = status?.match(/^已保存实验清单 · ([a-f0-9-]{36})$/u)?.[1];
      return id && id !== source ? id : undefined;
    });
  }
  const selector = action === 'RECHECK' ? '.experiment-rerun .experiment-matrix' : ':scope > .experiment-matrix';
  const plan = await wait(() => editor.querySelector(selector));
  if (!plan.textContent?.includes('20 项任务 × 3 个候选 × 3 次重复，共 180 项试验')) throw new Error();
  // Candidate configuration and task versions are separate disclosures.
  const pins = Array.from(plan.querySelectorAll(':scope > details > details > pre'), p => JSON.parse(p.textContent!));
  const tasks: { id: string }[] = JSON.parse(plan.querySelector(':scope > details > pre')!.textContent!);
  if (tasks.length !== 20 || new Set(tasks.map(t => t.id)).size !== 20) throw new Error();
  if (pins.length !== 3 || !Object.entries(targets).every(([h, id]) => pins.some(p =>
    p.harness === h && p.deployment_id === id && p.stage === 'preview'))) throw new Error();
  if (action === 'BASELINE') {
    if (!plan.textContent.includes('可执行 0 · 不兼容 180') || !button('确认保存实验')?.disabled
      || !plan.textContent.includes('没有可执行的试验')) throw new Error();
  } else if (plan.querySelector('[role="alert"]') || !plan.textContent.includes('探索实验')) throw new Error();
  if (action === 'RECHECK' && !plan.textContent.includes('重跑来源 · ' + source)) throw new Error();
  const pages = plan.querySelector<HTMLSelectElement>(':scope > label > select')!;
  if (pages.options.length !== 6) throw new Error();
  const keys = new Set<string>();
  for (let i = 0; i < 6; i++) {
    choose(pages, String(i));
    await wait(() => plan.querySelector('tbody td')?.textContent === String(30 * i + 1));
    const rows = plan.querySelectorAll<HTMLTableRowElement>('tbody tr');
    if (rows.length !== 30) throw new Error();
    rows.forEach((row, offset) => {
      const cells = Array.from(row.cells, cell => cell.textContent);
      const n = 30 * i + offset;
      if (cells[0] !== String(n + 1) || cells[1] !== tasks[Math.floor(n / 9)]?.id
        || !cells[2]?.startsWith(String(Math.floor(n / 3) % 3 + 1) + ' · ')
        || cells[3] !== String(n % 3 + 1) || (action === 'BASELINE' && !cells[4]?.includes('发布阶段不匹配'))) throw new Error();
      keys.add(JSON.stringify(cells.slice(1, 4)));
    });
  }
  if (keys.size !== 180) throw new Error();
}

export async function inspectMatrix(window: BrowserWindow, { targets }: Fixture) {
  const steps: MatrixStep[] = ['IMPORT', 'PUBLISH', 'BASELINE', 'EXPLORE', 'SAVE', 'RECHECK', 'RESAVE'];
  let original: string | undefined;
  for (const action of steps) {
    const args = JSON.stringify([targets, action, original]);
    try {
      const id = await window.webContents.executeJavaScript('(' + matrix.toString() + ')(...' + args + ')', true);
      if (action === 'SAVE') original = id;
      if (action === 'RESAVE' && original && id && id !== original) return { original, rerun: id };
    } catch {
      throw new SmokeFailure('HARNESS_MATRIX_' + action);
    }
  }
  throw new SmokeFailure('HARNESS_MATRIX_MISSING_RECEIPT');
}

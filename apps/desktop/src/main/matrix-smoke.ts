import type { BrowserWindow } from 'electron';
import { SmokeFailure } from './policy';
import type { comparisonDrill } from './smoke';

type Fixture = NonNullable<ReturnType<typeof comparisonDrill>>;

// Preflight only. Publish the bundled MIT sample in an empty qualification
// project, then save two unstarted exploratory manifests. No Run is submitted.
type MatrixStep = 'IMPORT' | 'PUBLISH' | 'REVISE' | 'REUSE' | 'BASELINE' | 'EXPLORE' | 'SAVE' | 'RECHECK' | 'RESAVE'
  | 'LOSE_PROJECT' | 'SWITCH_PROJECT' | 'EMPTY_PROJECT';
async function matrix(targets: Fixture['targets'] | null, action: MatrixStep, source?: string) {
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
  if (action === 'LOSE_PROJECT') {
    // The isolated dataset site withdraws the grant on this authenticated read.
    if (!source || !panel.querySelector('[aria-label="已选任务集版本"]')?.textContent?.includes(source)) throw new Error();
    await click('查看项目实验');
    return wait(() => !!button('刷新并选择工作台项目') && !panel.textContent?.includes(source) &&
      !panel.querySelector('[aria-label="已选任务集版本"]') && !panel.querySelector('.experiment-editor'));
  }
  if (action === 'SWITCH_PROJECT') {
    // The evaluation directory stays pinned until the user changes workbench project.
    const picker = () => document.querySelector<HTMLSelectElement>('#workbench-project');
    const original = picker()?.value;
    if (!original || !source || panel.textContent?.includes(source) || panel.querySelector('.experiment-editor')) throw new Error();
    await click('刷新并选择工作台项目');
    const select = await wait(() => {
      const control = picker();
      return control && !control.disabled && !control.value && control.options.length === 2 &&
        document.body.textContent?.includes('原项目已不可见，请重新选择。') ? control : null;
    });
    const other = select.options[1]!.value;
    if (!other || other === original || select.options[1]!.disabled) throw new Error();
    choose(select, other);
    return wait(() => !panel.isConnected && picker()?.value === other && !!document.querySelector('details.datasets'));
  }
  if (action === 'EMPTY_PROJECT') {
    if (!panel.open) panel.querySelector('summary')!.click();
    await wait(() => {
      const read = panel.querySelector<HTMLSelectElement>(':scope > label > select');
      return read?.options.length === 1 && read.selectedOptions[0]?.textContent?.endsWith(' · 只读') &&
        document.querySelector<HTMLSelectElement>('#workbench-project')?.value.endsWith('/' + read.value);
    });
    await click('查看项目实验');
    return wait(() => panel.textContent?.includes('暂无已保存实验。') && !panel.textContent.includes(source!) &&
      !panel.querySelector('textarea') && !document.querySelector('#harness-deployment'));
  }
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
  if (action === 'REVISE' || action === 'REUSE') {
    await click('载入 20 项示例');
    const text = await wait(() => {
      const box = panel.querySelector<HTMLTextAreaElement>(':scope > fieldset textarea');
      return box?.value.includes('Harniqo Starter 20') ? box : undefined;
    });
    if (action === 'REVISE') {
      const copy = JSON.parse(text.value);
      copy.confidential = true;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(text, JSON.stringify(copy));
      text.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(() => JSON.parse(text.value).confidential === true);
    }
    await click('校验并预览');
    const preview = await wait(() => panel.querySelector(':scope > fieldset > section'));
    if (action === 'REVISE') {
      if (!preview.textContent?.includes('保密，仅维护者可预览')) throw new Error();
      preview.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
      await click('发布任务集 v2');
      await wait(() => panel.querySelector('.experiment-editor'));
      return;
    }
    const id = preview.textContent?.match(/版本 ID · ([a-f0-9-]{36})/u)?.[1];
    if (!id || !preview.textContent?.includes(sample) || button('发布任务集 v1')) throw new Error();
    await click('打开已发布版本 v1');
    await wait(() => panel.querySelector('.experiment-editor'));
    const shown = panel.querySelector('[aria-label="已选任务集版本"]');
    if (!shown?.textContent?.includes(id) || !shown.textContent.includes(sample)
      || !shown.textContent.includes('项目成员可预览') || shown.querySelectorAll('article option').length !== 20) throw new Error();
    return id;
  }
  if (!targets) throw new Error();
  const editor = panel.querySelector('.experiment-editor')!;
  if (action === 'BASELINE' || action === 'EXPLORE') {
    const form = editor.querySelector('fieldset')!;
    if (action === 'BASELINE') {
      const candidates = Array.from(form.querySelectorAll<HTMLInputElement>('.experiment-targets input[type="checkbox"]'));
      if (candidates.length !== 3 || !Object.values(targets).every(id =>
        candidates.some(input => input.value === id && !input.checked && input.matches(':enabled')))) throw new Error();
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
  // Compare the visible groups with the actual pins, independent of the
  // deployment sort order. No endpoint or policy identifier leaves the page.
  const conditions=plan.querySelector('.candidate-conditions')!;
  const details=conditions.querySelector('details')!;
  if(!details.open) details.querySelector('summary')!.click();
  const table=conditions.querySelector<HTMLTableElement>('details[open] table[aria-label="候选计划条件"]')!;
  const rows=Array.from(table.tBodies[0]!.rows);
  if(rows.length!==pins.length) throw new Error();
  for(const [index,key] of ['model','endpoint_ref','parameters_sha256','environment_sha256','network_sha256'].entries()) {
    const values=pins.map(p=>p[key]);
    if(values.some(v=>!v)) throw new Error();
    for(const [i,row] of rows.entries()) {
      const displayed=row.cells[index+1]?.textContent;
      if(!row.cells[0]?.textContent?.includes(pins[i].name) || !displayed?.startsWith('第 ')) throw new Error();
      for(const [j,other] of rows.entries()) {
        if((values[i]===values[j])!==(displayed===other.cells[index+1]?.textContent)) throw new Error();
      }
    }
  }
  const split=pins.some(p=>pins.some(q=>p.model===q.model && p.endpoint_ref!==q.endpoint_ref));
  if(split!==conditions.textContent?.includes('同名模型使用了不同的端点引用')) throw new Error();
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
    await wait(() => plan.querySelector('table[aria-label="计划试验明细"] tbody td')?.textContent === String(30 * i + 1));
    const rows = plan.querySelectorAll<HTMLTableRowElement>('table[aria-label="计划试验明细"] tbody tr');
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

async function inspectStep(window: BrowserWindow, targets: Fixture['targets'] | null, action: MatrixStep, source?: string) {
  const args = JSON.stringify([targets, action, source]);
  try {
    return await window.webContents.executeJavaScript('(' + matrix.toString() + ')(...' + args + ')', true);
  } catch {
    throw new SmokeFailure('HARNESS_MATRIX_' + action);
  }
}

export async function inspectRemainingProject(window: BrowserWindow, previous: string) {
  for (const action of ['SWITCH_PROJECT','EMPTY_PROJECT'] as const) {
    if (await inspectStep(window, null, action, previous) !== true) throw new SmokeFailure('HARNESS_MATRIX_' + action);
  }
}

export async function inspectMatrix(window: BrowserWindow, fixture: Fixture | null) {
  const targets = fixture?.targets ?? null;
  const steps: MatrixStep[] = targets
    ? ['IMPORT', 'PUBLISH', 'BASELINE', 'EXPLORE', 'SAVE', 'RECHECK', 'RESAVE']
    : ['IMPORT', 'PUBLISH', 'REVISE', 'REUSE'];
  let original: string | undefined;
  for (const action of steps) {
    const id = await inspectStep(window, targets, action, original);
    if (action === 'REUSE' && id) {
      if (await inspectStep(window, null, 'LOSE_PROJECT', id) !== true) throw new SmokeFailure('HARNESS_MATRIX_LOSE_PROJECT');
      await inspectRemainingProject(window, id);
      return { dataset: id };
    }
    if (action === 'SAVE') original = id;
    if (action === 'RESAVE' && original && id && id !== original) return { original, rerun: id };
  }
  throw new SmokeFailure('HARNESS_MATRIX_MISSING_RECEIPT');
}

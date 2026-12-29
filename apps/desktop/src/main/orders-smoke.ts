import type { BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SmokeFailure } from './policy';
import type { comparisonDrill } from './smoke';

type Fixture = NonNullable<ReturnType<typeof comparisonDrill>>;
type Step = 'IMPORT' | 'PUBLISH' | 'PLAN' | 'SAVE' | 'START' | 'OPEN' | 'SCORES' | 'REPORT' | 'FRAME' | 'REPLY' | 'COSTS' | 'USAGE'
  | 'PREFLIGHT' | 'SAVE_RERUN' | 'COMPARE' | 'CANCEL_SAVE' | 'EXPORT' | 'AUDIT' | 'TRACE' | 'WITHDRAW' | 'SWITCH_PROJECT' | 'EMPTY_PROJECT';

export function checkOrderRates(rows: string[][], names: string[]) {
  const expected = ['全部', ...names].flatMap((name, i) =>
    ['首次','最终'].map(stage => [name + ' · ' + stage, ...Array(3).fill(i ? '1 / 1 · 100%' : '3 / 3 · 100%')]));
  if (names.length !== 3 || JSON.stringify(rows) !== JSON.stringify(expected)) {
    throw new SmokeFailure('HARNESS_ORDERS_RATES');
  }
}

// Runs inside the packaged renderer. Only START may dispatch work. Reading a
// previous run never publishes, confirms or starts an experiment.
async function exercise({ targets, tag, source }: Fixture, step: Step, index: number) {
  const wait = async <T>(read: () => T, ms = 18000) => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      const value = read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, step === 'SCORES' ? 500 : 100));
    }
    throw new Error();
  };
  const panel = await wait(() => document.querySelector<HTMLDetailsElement>('details.datasets'));
  const all = (root: ParentNode, query: string) => Array.from(root.querySelectorAll<HTMLElement>(query));
  const click = async (label: string) => {
    const button = await wait(() => all(panel, 'button:enabled').find(b => b.textContent?.trim() === label));
    if (!navigator.userActivation.isActive) throw new Error();
    button.click();
  };
  const set = (control: HTMLElement, value: string) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, value);
    control.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const name = 'Harniqo orders';
  if (!panel.open) panel.querySelector('summary')!.click();
  if (step === 'SWITCH_PROJECT') {
    // The evaluation directory stays pinned until the user changes workbench project.
    const picker = () => document.querySelector<HTMLSelectElement>('#workbench-project');
    const original = picker()?.value;
    const refresh = await wait(() => all(document, 'button:enabled').find(b => b.textContent === '刷新部署'));
    if (!original || !navigator.userActivation.isActive) throw new Error();
    refresh.click();
    const select = await wait(() => {
      const control = picker();
      return control && !control.disabled && !control.value && control.options.length === 2 &&
        document.body.textContent?.includes('原项目已不可见，请重新选择。') ? control : null;
    });
    const other = select.options[1]!.value;
    if (!other || other === original || select.options[1]!.disabled) throw new Error();
    select.value = other;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return wait(() => !panel.isConnected && picker()?.value === other && !!document.querySelector('details.datasets'));
  }
  if (step === 'EMPTY_PROJECT') {
    await wait(() => {
      const read = panel.querySelector<HTMLSelectElement>(':scope > label > select');
      return read?.options.length === 1 && read.selectedOptions[0]?.textContent?.endsWith(' · 只读') &&
        document.querySelector<HTMLSelectElement>('#workbench-project')?.value.endsWith('/' + read.value);
    });
    await click('查看项目实验');
    return wait(() => panel.textContent?.includes('暂无已保存实验。') && !panel.textContent.includes(source!.id));
  }
  if (step === 'OPEN') {
    await click('查看项目实验');
    const buttons = await wait(() => {
      const list = all(panel, 'button').filter(b => b.textContent?.includes(' · 可执行 3/3 · '));
      return list.length === (tag === 'orders-pair' ? 2 : 1) ? list : undefined;
    });
    const match = (b: HTMLElement) => b.textContent!.endsWith(' · ' + source?.id);
    if (source && buttons.filter(match).length !== 1) throw new Error();
    const next = tag === 'orders-pair' ? buttons.find(b => !match(b)) : buttons[0];
    await click(next!.textContent!.trim());
    return;
  }
  if (step === 'IMPORT') {
    await wait(() => panel.textContent?.includes('项目还没有已发布的任务集。'));
    await click('载入 20 项示例');
    const text = await wait(() => {
      const input = panel.querySelector<HTMLTextAreaElement>(':scope > fieldset textarea');
      return input?.value.includes('Harniqo Starter 20') ? input : undefined;
    });
    const sample = JSON.parse(text.value);
    const task = sample.tasks[0];
    if (sample.license !== 'MIT' || task.id !== 'orders' || task.verifier.expected !== 'East=55,West=60'
      || task.files[0].sha256 !== '0fac033f71991e63a140b44ac84aeb7d8d10a730053dd55cc0d5fff814088a97') throw new Error();
    task.prompt = '读取附件 orders.txt。仅统计 paid 订单的 amount，按地区求和。只回复一行，格式为 East=整数,West=整数。';
    set(text, JSON.stringify({ ...sample, name, confidential: true, tasks: [task] }));
    await click('校验并预览');
    return;
  }
  if (step === 'PUBLISH') {
    const preview = await wait(() => panel.querySelector(':scope > fieldset > section'));
    if (!preview.textContent?.includes(name + ' · v1 · 1 项') || !preview.textContent.includes('保密，仅维护者可预览')) throw new Error();
    preview.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await click('发布任务集 v1');
    return;
  }
  if (step === 'PLAN') {
    const form = await wait(() => panel.querySelector('.experiment-editor > fieldset'));
    const candidates = all(form, ':scope > label > input[type="checkbox"]').filter(o => o.parentElement?.textContent?.includes(' · '));
    if (candidates.length !== 3 || form.querySelector('select')!.value !== 'exploratory') throw new Error();
    for (const option of candidates) option.click();
    for (const [label, value] of [['重复次数', '1'], ['最大并发', '3']] as const) {
      set(all(form, 'input[type="number"]').find(o => o.parentElement?.textContent?.includes(label))!, value);
    }
    await click('预检实验');
    return;
  }
  const plan = await wait(() => panel.querySelector(step === 'SAVE_RERUN'
    ? '.experiment-rerun .experiment-matrix' : '.experiment-matrix'));
  const summary = plan.textContent!;
  const pins = all(plan, ':scope > details > details > pre').map(p => JSON.parse(p.textContent!));
  if (!summary.includes(name + ' · v1 · 探索实验') || !summary.includes('1 项任务 × 3 个候选 × 1 次重复，共 3 项试验')
    || !summary.includes('可执行 3 · 不兼容 0') || !summary.includes('实验最多 3 次运行') || !summary.includes('未启用自动重试')
    || pins.length !== 3 || !Object.entries(targets).every(([h, id]) => pins.some(p =>
      p.harness === h && p.deployment_id === id && p.stage === 'preview'))) throw new Error();
  const experimentId = summary.match(/实验 ID · ([a-f0-9-]{36})/u)![1]!;
  // A linked experiment also displays its parent's digest, before its own.
  const manifest = all(plan, ':scope > p').map(p => p.textContent?.match(/^清单 SHA-256 · ([a-f0-9]{64})$/u)?.[1])
    .find(Boolean);
  if (!manifest) throw new Error();
  if (source) {
    if (tag === 'orders-export' || tag === 'orders-withdraw' || tag === 'orders-reassign' || step === 'PREFLIGHT' || (step === 'SCORES' && index === 1)) {
      if (source.id !== experimentId || source.sha256 !== manifest) throw new Error();
    } else if (source.id === experimentId || source.sha256 === manifest
      || !summary.includes('重跑来源 · ' + source.id) || !summary.includes('原清单 SHA-256 · ' + source.sha256)) {
      throw new Error();
    }
  }
  if (step === 'PREFLIGHT') {
    await click('预检固定版本重跑');
    return;
  }
  if (step === 'SAVE_RERUN') {
    await click('确认保存重跑实验');
    await wait(() => panel.textContent?.includes('已保存实验清单 · ' + experimentId)
      && !panel.querySelector('.experiment-rerun .experiment-matrix'));
    return;
  }
  if (step === 'SAVE') {
    await click('确认保存实验');
    await wait(() => panel.textContent?.includes('已保存实验清单 · ' + experimentId));
    return;
  }
  if (step === 'START') {
    await click('启动实验');
    await wait(() => panel.textContent?.includes('将按清单派发 3 项试验'));
    await click('确认启动实验');
    return;
  }
  if (step === 'SCORES') {
    await wait(() => {
      const status = panel.querySelector('.experiment-execution')?.textContent;
      if (!status?.includes('执行结束')) return false;
      if (!status.includes('运行成功 3') || /未通过 [1-9]|评分异常 [1-9]/u.test(status)) throw new Error();
      return status.includes('独立评分 · 通过 3 · 未通过 0 · 评分异常 0 · 待出分 0 · 缺少评分 0');
    }, 390000);
    return;
  }
  if (step === 'REPORT') await click('查看实验报告');
  const rates = await wait(() => panel.querySelector('table[aria-label="首次与最终结果"]'));
  const rows = all(panel, 'table[aria-label="报告试验明细"] > tbody');
  if (rows.length !== 3) throw new Error();
  if (step === 'REPORT') {
    const measures = all(rates, 'tbody tr').map(r => all(r, 'th,td').slice(0, 4).map(x => x.textContent));
    return { experimentId, manifest, measures, names: pins.map(p => p.name), candidates: pins.map(p => p.harness) };
  }
  if (step === 'EXPORT' || step === 'CANCEL_SAVE' || step === 'AUDIT' || step === 'TRACE' || step === 'WITHDRAW') {
    const trace = step === 'TRACE';
    const label = trace ? '脱敏轨迹' : step === 'AUDIT' ? '对账报告' : '清单与报告';
    const button = await wait(() => all(trace ? rows[index]! : panel, 'button:enabled')
      .find(b => b.textContent === '导出' + label));
    const box = button.parentElement!;
    button.scrollIntoView({ block: 'center', behavior: 'instant' });
    if (!navigator.userActivation.isActive) throw new Error();
    button.click();
    const expected = step === 'CANCEL_SAVE' ? '已取消保存。' : label + '已保存。';
    return wait(() => {
      const message = box.querySelector('[role=status]')?.textContent;
      if (step === 'WITHDRAW') {
        if (message === label + '已保存。') throw new Error();
        if (box.isConnected || panel.textContent?.includes(experimentId) ||
            !panel.textContent?.includes('已失去导出权限，文件未保存。')) return false;
        return panel.textContent.includes('暂无可读取的项目。');
      }
      if (box.querySelector('[role=alert]') || !box.isConnected) throw new Error();
      return message === expected;
    }, 135000);
  }
  if (step === 'COMPARE') {
    await click('对比历史实验');
    const parent = await wait(() => all(panel, 'button:enabled').find(b =>
      b.textContent?.endsWith(' · 3/3 · ' + source!.id)));
    await click(parent.textContent!.trim());
    const table = await wait(() => panel.querySelector('table[aria-label="历史实验结果对比"]'));
    const section = table.parentElement!;
    const text = section.textContent!;
    const scores = all(table, 'tbody tr').map(row => all(row, 'td').slice(0, 4).map(c => c.textContent));
    const paired = all(section, 'table[aria-label="按部署对比候选"] tbody tr');
    if (!text.includes('历史实验 · ' + source!.id) || !text.includes('未发现已核对条件的差异')
      || !text.includes('已配对 3 项，结果变化 0 项。当前未配对 0 项，历史未配对 0 项。')
      || scores.length !== 2 || !scores.every(row => row.length === 4 && row.every(c => c === '3 / 3'))
      || paired.length !== 3 || !Object.values(targets).every(id => paired.some(row =>
        row.querySelector('th')?.textContent === id && all(row, 'td').filter(c =>
          c.textContent?.includes('通过 1 / 1 · 交付 1 / 1')).length === 2))) throw new Error();
    return { source, scores, paired: paired.length, changed: 0 };
  }
  if (step === 'FRAME') {
    const table = index === 0 ? rates : index === 1 ? rows[0]!.closest('table')!
      : panel.querySelector('table[aria-label="历史实验结果对比"]')!;
    await document.fonts.ready;
    table.scrollIntoView({ block: 'center', behavior: 'instant' });
    // Layout changes immediately. Wait for the scrolled frame to be painted
    // before measuring the table for Electron's compositor.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return wait(() => {
      const { left, top, right, bottom } = table.getBoundingClientRect();
      if (!table.checkVisibility() || left < 0 || top < 0 || right > innerWidth || bottom > innerHeight
        || ![left + 4, right - 4].every(x => [top + 4, bottom - 4].every(y =>
          table.contains(document.elementFromPoint(x, y))))) return;
      return { x: Math.floor(left), y: Math.floor(top), width: Math.ceil(right) - Math.floor(left),
        height: Math.ceil(bottom) - Math.floor(top) };
    });
  }
  if (step === 'COSTS') {
    await click('核对各候选费用');
    const costs = await wait(() => panel.querySelector('table[aria-label="各候选费用"]'));
    const bills = all(costs, 'tbody tr');
    if (bills.length !== pins.length) throw new Error();
    return bills.map((bill, i) => {
      if (bill.querySelector('bdi')?.textContent !== pins[i].name ||
        !bill.textContent?.includes('已受理 1 项')) throw new Error();
      return { harness: pins[i].harness, settlement: bill.querySelector('strong')!.textContent };
    });
  }
  if (step === 'USAGE') {
    await click('查看实验用量与费用');
    const usage = await wait(() => panel.querySelector('table[aria-label="实验执行与评分账单"]'));
    const items = all(usage, ':scope > tbody > tr');
    if (items.length !== pins.length) return { failure: 'ROWS' };
    return items.map((item, i) => {
      const [attempt, grade] = all(item, 'details');
      if (item.querySelector('td')?.textContent !== String(i + 1)) return { failure: 'ORDINAL' };
      if (attempt?.querySelector('summary')?.textContent !== '1 次尝试') return { failure: 'ATTEMPT' };
      if (!grade?.querySelector('summary')?.textContent?.startsWith('客观评分')) return { failure: 'GRADE' };
      for (const detail of [attempt, grade]) detail.querySelector('summary')!.click();
      const line = (root: HTMLElement, prefix: string) =>
        all(root, 'p').find(p => p.textContent?.startsWith(prefix))?.textContent;
      const tokens = line(attempt, '输入 ');
      const verification = line(grade, '评分 ID · ');
      const estimate = line(attempt, '估算 · ');
      if (!tokens) return { failure: 'TOKENS' };
      if (!verification) return { failure: 'VERIFICATION' };
      if (pins[i].rate_version ? !estimate?.endsWith('价格版本 ' + pins[i].rate_version) : !!estimate) {
        return { failure: !estimate ? 'MISSING_RATE' : pins[i].rate_version ? 'RATE_VERSION' : 'UNPINNED_RATE' };
      }
      return { harness: pins[i].harness, tokens, verification, estimate: estimate ?? null };
    });
  }
  const row = rows[index]!;
  const cells = all(row, ':scope > tr:first-child > td').map(c => c.textContent);
  if (!cells[1]?.includes(' / ' + pins[index].name + ' / 1') || cells[2] !== '评分通过'
    || !cells[3]?.startsWith('评分通过') || cells[4] !== '交付已核验') throw new Error();
  row.querySelector('button')!.click();
  const detail = await wait(() => all(row, 'summary').find(s => s.textContent === '指令与回复'));
  detail.click();
  const answer = detail.parentElement!.querySelectorAll('pre')[1]!.textContent!.trim();
  if (answer !== 'East=55,West=60') throw new Error();
  return { harness: pins[index].harness, answer, passed: true, delivered: true };
}

export async function inspectOrders(window: BrowserWindow, fixture: Fixture) {
  const step = async (action: Step, index = 0) => {
    try {
      const args = JSON.stringify([fixture, action, index]);
      return await window.webContents.executeJavaScript('(' + exercise.toString() + ')(...' + args + ')', true);
    } catch { throw new SmokeFailure('HARNESS_ORDERS_' + action + '_' + index); }
  };
  if (fixture.tag === 'orders-submit') {
    for (const action of ['IMPORT','PUBLISH','PLAN','SAVE','START'] as const) await step(action);
  } else {
    await step('OPEN');
    if (fixture.tag === 'orders-rerun') {
      await step('SCORES', 1);
      for (const action of ['PREFLIGHT','SAVE_RERUN','START'] as const) await step(action);
    }
  }
  await step('SCORES');
  const { measures, names, ...report } = await step('REPORT');
  checkOrderRates(measures, names);
  const totals = measures.slice(0, 2).map((row: string[]) => row.slice(1));
  const comparison = (fixture.tag === 'orders-pair' || fixture.tag === 'orders-rerun') && await step('COMPARE');
  if (process.env.HARNIQO_SMOKE_ORDER_SCREENSHOTS === '1') {
    window.showInactive();
    try {
      const images = ['orders-rates.png','orders-trials.png'];
      if (comparison) images.push('orders-history.png');
      for (const [i, name] of images.entries()) {
        const rect = await step('FRAME', i);
        const image = await window.webContents.capturePage(rect);
        if (image.isEmpty()) throw new SmokeFailure('HARNESS_ORDERS_IMAGE');
        await writeFile(join(process.env.HARNIQO_SMOKE_PROFILE!, name), image.toPNG(), { flag: 'wx', mode: 0o600 });
      }
    } finally {
      window.hide();
    }
  }
  const replies = [];
  for (let i = 0; i < 3; i++) replies.push(await step('REPLY', i));
  const costs = await step('COSTS');
  const usage = await step('USAGE');
  if (!Array.isArray(usage) || usage.length !== 3) throw new SmokeFailure('HARNESS_ORDERS_USAGE_ROWS');
  for (const [i, row] of usage.entries()) {
    if (row.failure) throw new SmokeFailure('HARNESS_ORDERS_USAGE_' + row.failure + '_' + i);
  }
  const dialogs: Step[] = [];
  if (fixture.tag === 'orders-export' || fixture.tag === 'orders-withdraw' || fixture.tag === 'orders-reassign') {
    const actions: Step[] = fixture.tag === 'orders-export' ? ['CANCEL_SAVE','EXPORT','AUDIT','TRACE'] : ['WITHDRAW'];
    if (fixture.tag === 'orders-reassign') actions.push('SWITCH_PROJECT', 'EMPTY_PROJECT');
    window.showInactive();
    try {
      for (const action of actions) {
        if (await step(action, action === 'TRACE' ? 2 : 0) !== true) throw new SmokeFailure('HARNESS_ORDERS_DIALOG');
        dialogs.push(action);
      }
    } finally {
      window.hide();
    }
  }
  return { ...report, totals, replies, costs, usage, ...(comparison && { comparison }), ...(dialogs.length && { dialogs }),
    submitted: fixture.tag === 'orders-submit' || fixture.tag === 'orders-rerun' };
}

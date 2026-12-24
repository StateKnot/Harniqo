import { useEffect, useMemo, useRef } from 'react';
import type { RunFile } from '../shared/interface';
import type { Preview } from '../shared/preview';

export type Inspected = { file: RunFile; page: number; result: Preview };

// Limit the LCS table and rendered change log. Large files still get an exact digest and side-by-side views.
function changes(before: string, after: string) {
  if (before === after) return '本页文字相同';
  if (before.length + after.length > 160000) return '文字较长，请并排查看。';
  const a = before.split('\n');
  const b = after.split('\n');
  const stride = b.length + 1;
  if ((a.length + 1) * stride > 1500000) return '行数较多，请并排查看。';
  const table = new Uint32Array((a.length + 1) * stride);
  for (let i = a.length - 1; i >= 0; --i) {
    for (let j = b.length - 1; j >= 0; --j) {
      const pos = i * stride + j;
      table[pos] = a[i] === b[j] ? table[pos + stride + 1]! + 1 : Math.max(table[pos + stride]!,table[pos + 1]!);
    }
  }
  const lines: string[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    const pos = i * stride + j;
    if (a[i] === b[j]) { i++; j++; }
    else if (i < a.length && (j === b.length || table[pos + stride]! >= table[pos + 1]!)) {
      lines.push('− ' + (i + 1) + '  ' + a[i++]);
    } else lines.push('+ ' + (j + 1) + '  ' + b[j++]);
  }
  return lines.join('\n');
}

function compare(a: Preview, b: Preview) {
  if (a.kind === 'text' && b.kind === 'text') {
    if ((a.pages > 1 && !a.text.trim()) || (b.pages > 1 && !b.text.trim())) return '所选页面缺少可比较的文字，请翻页查看。';
    return changes(a.text,b.text);
  }
  if (a.kind !== 'bitmap' || b.kind !== 'bitmap') return '文件类型不同，请并排查看。';
  if (a.width !== b.width || a.height !== b.height) return '预览尺寸不同，请并排查看。';
  let count = 0;
  for (let i = 0; i < a.pixels.length; i += 4) {
    if (a.pixels[i] !== b.pixels[i] || a.pixels[i+1] !== b.pixels[i+1]
      || a.pixels[i+2] !== b.pixels[i+2] || a.pixels[i+3] !== b.pixels[i+3]) count++;
  }
  return '本页预览中有 ' + count.toLocaleString() + ' 个像素不同。';
}

function Page({ item, busy, load }: { item: Inspected; busy: boolean; load: (page: number) => void }) {
  const { result, page, file } = item;
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (result.kind === 'bitmap') {
      const image = new ImageData(new Uint8ClampedArray(result.pixels),result.width,result.height);
      ref.current?.getContext('2d')?.putImageData(image,0,0);
    }
  }, [result]);
  return <div className="artifact-page">
    <strong><bdi>{file.name}</bdi></strong>
    <p><bdi>{result.label}</bdi> · {page} / {result.pages}</p>
    {result.pages > 1 && <div className="artifact-buttons">
      <button type="button" disabled={busy || page <= 1} onClick={() => load(page-1)}>上一页</button>
      <button type="button" disabled={busy || page >= result.pages} onClick={() => load(page+1)}>下一页</button>
    </div>}
    {result.kind === 'text' ? <pre>{result.pages > 1 && !result.text.trim() ? '本页没有可预览的文字，可继续翻页。' : result.text || '（空文件）'}</pre>
      : <canvas ref={ref} width={result.width} height={result.height} aria-label="只读页面" />}
  </div>;
}

export function ArtifactPreview({ current, previous, load, busy }: {
  current: Inspected; previous?: Inspected | undefined; busy: boolean;
  load: (file: RunFile, page: number, previous: boolean) => void;
}) {
  const diff = useMemo(() => previous && compare(previous.result,current.result),[previous,current]);
  return <section aria-label="文件内容">
    {previous && <><p><strong>基准与当前的差异</strong> · {previous.file.sha256 === current.file.sha256 ? '文件内容相同' : '文件内容不同'}
      {' · '}{current.file.sizeBytes - previous.file.sizeBytes} 字节变化</p>
      <pre aria-label="本页差异">{diff}</pre></>}
    <div className="artifact-pages">
      {previous && <Page item={previous} busy={busy} load={page => load(previous.file,page,true)} />}
      <Page item={current} busy={busy} load={page => load(current.file,page,false)} />
    </div>
    <p>只读预览可能省略格式、批注、图片和交互内容。差异按当前展示的页面计算。</p>
  </section>;
}

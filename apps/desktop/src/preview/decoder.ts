import 'pdfjs-dist/build/pdf.worker.mjs';
import { AnnotationMode, getDocument } from 'pdfjs-dist';
import { maxCharacters, maxEdge, type Preview } from '../shared/preview';
import { office } from './office';

const maxPixels = 16_000_000;

function surface(w: number, h: number) {
  if (!Number.isFinite(w + h) || w <= 0 || h <= 0) throw Error('dimensions');
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(maxEdge, Math.ceil(w));
  canvas.height = Math.min(maxEdge, Math.ceil(h));
  return canvas;
}

function bitmap(canvas: HTMLCanvasElement, label: string, pages = 1): Preview {
  const { width, height } = canvas;
  const pixels = canvas.getContext('2d')!.getImageData(0, 0, width, height).data;
  return { kind: 'bitmap', label, pages, width, height, pixels };
}

function dimensions(data: Uint8Array, png: boolean) {
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  if (png) {
    if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(12) !== 0x49484452) throw Error('bad_png');
    return [view.getUint32(16), view.getUint32(20)] as const;
  }
  if (view.getUint16(0) !== 0xffd8) throw Error('bad_jpeg');
  let pos = 2;
  while (pos < data.length) {
    if (data[pos++] !== 0xff) break;
    while (data[pos] === 0xff) pos++;
    const marker = data[pos++];
    const size = view.getUint16(pos);
    if (size < 2 || pos + size > data.length || marker === 0xda) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) return [view.getUint16(pos + 5), view.getUint16(pos + 3)] as const;
    pos += size;
  }
  throw Error('bad_jpeg');
}

async function decode(): Promise<Preview> {
  const response = await fetch('/input', { credentials: 'omit', redirect: 'error' });
  if (!response.ok) throw Error('no_input');
  const format = response.headers.get('X-Format');
  const page = Number(response.headers.get('X-Page'));
  const data = new Uint8Array(await response.arrayBuffer());
  if (format === 'pdf') {
    if (new TextDecoder().decode(data.subarray(0, 5)) !== '%PDF-') throw Error('bad_pdf');
    const task = getDocument({ data, useWorkerFetch: false, useWasm: false, enableXfa: false,
      disableFontFace: true, useSystemFonts: false, maxImageSize: maxPixels, stopAtErrors: true,
      canvasMaxAreaInBytes: maxPixels * 4, isImageDecoderSupported: false, disableAutoFetch: true });
    const pdf = await task.promise;
    if (pdf.numPages > 10000 || page > pdf.numPages) throw Error('bad_page');
    const selected = await pdf.getPage(page);
    const base = selected.getViewport({ scale: 1 });
    const viewport = selected.getViewport({ scale: Math.min(2, maxEdge / Math.max(base.width, base.height)) });
    const canvas = surface(viewport.width, viewport.height);
    await selected.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE }).promise;
    return bitmap(canvas, 'PDF 页面', pdf.numPages);
  }
  if (format === 'docx' || format === 'xlsx' || format === 'pptx') {
    const result = office(data, format, page);
    if (result.kind !== 'text' || (result.pages === 1 && !result.text.trim()) || result.text.length > maxCharacters) throw Error('no_text');
    return result;
  }
  if (page !== 1) throw Error('bad_page');
  if (format === 'png' || format === 'jpg') {
    const [w,h] = dimensions(data, format === 'png');
    if (!w || !h || w * h > maxPixels || Math.max(w,h) > 16384) throw Error('image_too_large');
    const source = await createImageBitmap(new Blob([data], { type: format === 'png' ? 'image/png' : 'image/jpeg' }));
    const scale = Math.min(1, maxEdge / Math.max(source.width,source.height));
    const canvas = surface(source.width * scale, source.height * scale);
    canvas.getContext('2d')!.drawImage(source,0,0,canvas.width,canvas.height);
    source.close();
    return bitmap(canvas, w + ' × ' + h);
  }
  if (format !== 'text') throw Error('bad_format');
  const text = new TextDecoder('utf-8',{fatal:true}).decode(data);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) throw Error('binary');
  return { kind: 'text', pages: 1, label: 'UTF-8 纯文本', text };
}

Object.assign(window, { previewResult: decode().catch(() => null) });

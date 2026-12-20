import { BrowserWindow, session } from 'electron';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { maxCharacters, maxEdge, type Format, type Preview } from '../shared/preview';
import { FileInputError } from './files';

const policy = "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'";
const unsupported = () => new FileInputError('preview_unsupported');

// Reconstruct the reply instead of passing arbitrary decoder objects to the signed-in window.
function checked(value: Preview | null, format: Format, page: number): Preview {
  if (!value || !Number.isSafeInteger(value.pages) || value.pages < page || value.pages > 10000
    || typeof value.label !== 'string' || value.label.length > 200) throw unsupported();
  const { pages, label } = value;
  if (value.kind === 'text' && typeof value.text === 'string' && value.text.length <= maxCharacters
    && ['text','docx','xlsx','pptx'].includes(format)) return { kind: 'text', pages, label, text: value.text };
  if (value.kind === 'bitmap' && ['png','jpg','pdf'].includes(format)) {
    const { width, height, pixels } = value;
    if ([width,height].every(n => Number.isSafeInteger(n) && n > 0 && n <= maxEdge)
      && pixels instanceof Uint8ClampedArray && pixels.byteLength === width * height * 4) {
      return { kind: 'bitmap', pages, label, width, height, pixels: pixels.slice() };
    }
  }
  throw unsupported();
}

export function createPreviewer(root: string, bundle?: { sha256: string; size: number }) {
  const isolated = session.fromPartition('harniqo-preview', { cache: false });
  isolated.setPermissionRequestHandler((_window, _permission, reply) => reply(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.setDevicePermissionHandler(() => false);
  isolated.on('will-download', event => event.preventDefault());
  let active = false;
  return async (bytes: Uint8Array<ArrayBuffer>, format: Format, page: number, signal: AbortSignal): Promise<Preview> => {
    if (active) throw new FileInputError('file_selection_busy');
    if (!bundle || signal.aborted) throw unsupported();
    active = true;
    let view: BrowserWindow | undefined;
    const origin = 'harniqo://' + randomUUID();
    const allowed = new Set([origin + '/index.html', origin + '/preview.js', origin + '/input']);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
    const dispose = () => { if (view && !view.isDestroyed()) view.destroy(); };
    let abort!: () => void;
    const timedOut = new Promise<never>((_, reject) => { abort = () => reject(unsupported()); });
    try {
      const code = await readFile(path.join(root, 'renderer', 'preview.js'));
      if (code.length !== bundle.size || createHash('sha256').update(code).digest('hex') !== bundle.sha256) throw unsupported();
      isolated.webRequest.onBeforeRequest((details, reply) => reply({ cancel: !allowed.has(details.url) || details.method !== 'GET' }));
      await isolated.protocol.handle('harniqo', request => {
        if (request.method !== 'GET' || !allowed.delete(request.url)) return new Response(null, { status: 404 });
        const headers = { 'Content-Security-Policy': policy, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
        if (request.url === origin + '/input') return new Response(bytes, {
          headers: { ...headers, 'Content-Type': 'application/octet-stream', 'X-Format': format, 'X-Page': String(page) },
        });
        if (request.url === origin + '/preview.js') return new Response(Uint8Array.from(code), {
          headers: { ...headers, 'Content-Type': 'text/javascript' },
        });
        return new Response('<!doctype html><meta charset="UTF-8"><script type="module" src="/preview.js"></script>', {
          headers: { ...headers, 'Content-Type': 'text/html' },
        });
      });
      deadline.throwIfAborted();
      view = new BrowserWindow({ show: false, webPreferences: {
        session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, webviewTag: false, devTools: false, backgroundThrottling: false,
      } });
      const contents = view.webContents;
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', event => event.preventDefault());
      contents.on('will-redirect', event => event.preventDefault());
      contents.on('will-attach-webview', event => event.preventDefault());
      deadline.addEventListener('abort', abort, { once: true });
      contents.once('render-process-gone', abort);
      await Promise.race([view.loadURL(origin + '/index.html'), timedOut]);
      // Only a constant expression is evaluated. File contents never become source or a URL.
      const result = await Promise.race([contents.executeJavaScript('window.previewResult'), timedOut]);
      deadline.throwIfAborted();
      return checked(result, format, page);
    } catch {
      throw unsupported();
    } finally {
      deadline.removeEventListener('abort', abort);
      dispose();
      isolated.protocol.unhandle('harniqo');
      isolated.webRequest.onBeforeRequest(null);
      active = false;
    }
  };
}

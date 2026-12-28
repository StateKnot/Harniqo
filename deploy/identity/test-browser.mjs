#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const authorization = new URL(process.argv[2]);
const issuer = new URL(process.env.HARNIQO_TEST_ISSUER);
const username = process.env.HARNIQO_TEST_USERNAME;
const password = (await readFile(process.env.HARNIQO_TEST_PASSWORD_FILE, 'utf8')).trimEnd();
if (authorization.origin !== issuer.origin || !username || !password) throw new Error('Invalid browser qualification input');
const certificatePath = process.env.HARNIQO_TEST_CERT;
const certificateOptions = [];
if (certificatePath) {
  const certificate = new X509Certificate(await readFile(certificatePath));
  const pin = createHash('sha256').update(certificate.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  certificateOptions.push('--ignore-certificate-errors-spki-list=' + pin);
}
const chrome = process.env.HARNIQO_TEST_CHROME || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium');
const profile = await mkdtemp(path.join(tmpdir(), 'harniqo-oidc-browser-'));
const browser = spawn(chrome, [
  '--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-port=0', '--user-data-dir=' + profile,
  ...certificateOptions, 'about:blank',
], { stdio: 'ignore' });
const browserDone = new Promise(resolve => {
  browser.once('error', resolve);
  browser.once('exit', resolve);
});
const deadline = Date.now() + 13000;
const remaining = () => Math.max(0, deadline - Date.now());
let connection;
let nextId = 0;
let stopped = false;
const stop = () => { stopped = true; browser.kill('SIGTERM'); };
process.once('SIGTERM', stop);
process.once('SIGINT', stop);

async function waitFor(read, label) {
  while (!stopped && Date.now() < deadline && browser.exitCode === null && browser.signalCode === null) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error('Browser qualification did not reach ' + label);
}

function cdp(method, params) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      connection.removeEventListener('message', onMessage);
      reject(new Error('Browser debugger response timed out'));
    }, remaining());
    function onMessage(event) {
      const response = JSON.parse(event.data);
      if (response.id !== id) return;
      clearTimeout(timeout);
      connection.removeEventListener('message', onMessage);
      if (response.error) reject(new Error('Browser debugger request failed'));
      else resolve(response.result);
    }
    connection.addEventListener('message', onMessage);
    connection.send(JSON.stringify({ id, method, params }));
  });
}

let phase = 'startup';
try {
  const port = await waitFor(async () => {
    try { return Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); }
    catch { return 0; }
  }, 'debugger startup');
  // Chrome can publish DevToolsActivePort before it registers the first tab.
  // Wait only for our blank page, within the original startup deadline.
  phase = 'target';
  const pageSocket = await waitFor(async () => {
    let response;
    try {
      response = await fetch('http://127.0.0.1:' + port + '/json/list', {
        signal: AbortSignal.timeout(remaining()), redirect: 'error',
      });
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') return;
      throw error;
    }
    const pages = await response.json();
    return pages.find(page => page.type === 'page' && page.url === 'about:blank')?.webSocketDebuggerUrl;
  }, 'the initial browser tab');
  phase = 'socket';
  connection = new WebSocket(pageSocket);
  await once(connection, 'open', { signal: AbortSignal.timeout(remaining()) });
  phase = 'authorization';
  const navigation = await cdp('Page.navigate', { url: authorization.href });
  if (navigation.errorText) throw new Error('Browser authorization page failed to load');
  const loginForm = `location.origin === ${JSON.stringify(issuer.origin)}
    && Boolean(document.querySelector('#kc-form-login #username') && document.querySelector('#kc-form-login #password'))`;
  await waitFor(async () => {
    const value = await cdp('Runtime.evaluate', { expression: loginForm, returnByValue: true });
    return value.result?.value === true;
  }, 'the trusted Keycloak login page');
  phase = 'submit';
  await cdp('Runtime.evaluate', { expression: `(() => {
    if (!(${loginForm})) throw new Error('Login page changed');
    document.querySelector('#kc-form-login #username').value = ${JSON.stringify(username)};
    document.querySelector('#kc-form-login #password').value = ${JSON.stringify(password)};
    document.querySelector('#kc-form-login').requestSubmit();
  })()` });
  phase = 'callback';
  const callback = new URL(authorization.searchParams.get('redirect_uri'));
  await waitFor(async () => {
    // The login page's JS context is destroyed during the redirect.
    const { frameTree } = await cdp('Page.getFrameTree', {});
    const target = URL.parse(frameTree.frame.url);
    return target?.origin === callback.origin && target.pathname === callback.pathname;
  }, 'the desktop loopback callback');
} catch (error) {
  // Report only a fixed phase and source line, never browser or issuer details.
  if (browser.exitCode !== null || browser.signalCode !== null) phase = 'browser_exited';
  const line = error.stack?.match(/test-browser[.]mjs:(\d+)/)?.[1] ?? 'unknown';
  console.error('Browser check failed at ' + phase + ' line ' + line);
  // The installed desktop suppresses child stderr. Share only a fixed phase
  // with the temporary qualification parent, never an exception or URL.
  if (process.env.HARNIQO_TEST_BROWSER_FAILURE_FILE) {
    await writeFile(process.env.HARNIQO_TEST_BROWSER_FAILURE_FILE, phase + '\n',
      { flag: 'wx', mode: 0o600 }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  process.removeListener('SIGTERM', stop);
  process.removeListener('SIGINT', stop);
  connection?.close();
  if (browser.exitCode === null && browser.signalCode === null) browser.kill('SIGTERM');
  const exited = await Promise.race([browserDone.then(() => true), delay(1200, false)]);
  if (!exited) {
    browser.kill('SIGKILL');
    await browserDone;
  }
  await rm(profile, { force: true, recursive: true, maxRetries: 3 });
}

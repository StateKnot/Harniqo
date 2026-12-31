import { spawn } from 'node:child_process';
import { lstat, mkdtemp, chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2).filter((arg) => arg !== '--');
let packaged = false;
let receiptPath;
let releaseReceipt, installer;
let executable;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--packaged') packaged = true;
  else if (args[i] === '--receipt' && args[i + 1]) receiptPath = path.resolve(args[++i]);
  else if (args[i] === '--release-receipt' && args[i + 1]) releaseReceipt = path.resolve(args[++i]);
  else if (args[i] === '--installer' && args[i + 1]) installer = path.resolve(args[++i]);
  else if (args[i] === '--app' && args[i + 1]) { executable = path.resolve(args[++i]); packaged = true; }
  else throw new Error(`Unknown smoke argument: ${args[i]}`);
}
let installed;
if (releaseReceipt || installer) {
  if (!releaseReceipt || !installer || !executable || !receiptPath) throw new Error('Supply --app, --release-receipt, --installer and --receipt together');
  if ([releaseReceipt, installer, executable].includes(receiptPath)) throw new Error('Use a separate output receipt');
  await mkdir(path.dirname(receiptPath), {recursive:true, mode:0o700});
  if (await lstat(receiptPath).catch(error => { if (error.code !== 'ENOENT') throw error; })) throw new Error('Output receipt already exists');
  const {installedBuild} = await import('./installed-smoke.mjs');
  installed = await installedBuild(releaseReceipt, installer, executable);
  executable = installed.app;
}
if (packaged && !executable) executable = JSON.parse(await readFile(path.join(directory, 'artifacts/package.json'), 'utf8')).executablePath;
if (!packaged) executable = require('electron');
const expected = installed?.expected ?? JSON.parse(await readFile(path.join(directory, 'dist/build-info.json'), 'utf8'));
if (expected.updatePolicy) {
  expected.updateChannel = expected.updatePolicy.channel;
  delete expected.updatePolicy;
}
const createdProfile = await mkdtemp(path.join(os.tmpdir(), 'harniqo-native-smoke-'));
let profile = createdProfile;
let output = '';
let timedOut = false;
let result;
try {
  profile = await realpath(createdProfile);
  if (process.platform !== 'win32') await chmod(profile, 0o700);
  await mkdir(path.join(profile, 'session'));
  const environment = { ...process.env, HARNIQO_SMOKE: '1', HARNIQO_SMOKE_PROFILE: profile, HARNIQO_SMOKE_EXPECT_PACKAGED: packaged ? '1' : '0' };
  // Avoid inherited Electron/Node debugging or run-as-Node modes changing what the smoke actually exercises.
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_INSPECT_RESUME_ON_START', 'ELECTRON_ENABLE_LOGGING']) delete environment[key];
  const decision = /^(allow|deny|revoke)-[0-9a-f]{8}$/.test(environment.HARNIQO_SMOKE_HERMES_DRILL ?? '')
    || environment.HARNIQO_SMOKE_APPROVAL_DRILL !== undefined;
  if (decision && !process.stdin.isTTY) throw new Error('HARNESS_DRILL_TERMINAL_REQUIRED');
  const child = spawn(executable, packaged ? [] : [directory], { cwd: directory, env: environment,
    stdio: [decision ? 'inherit' : 'ignore', 'pipe', 'ignore'], windowsHide: false });
  const harness = process.env.HARNIQO_SMOKE_HARNESS_PROMPT !== undefined
    || process.env.HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID !== undefined;
  const timeout = process.env.HARNIQO_SMOKE_COMPARISON_DRILL ? 560000
    : process.env.HARNIQO_SMOKE_MIXED_DRILL ? 110000
  : process.env.HARNIQO_SMOKE_HERMES_DRILL?.startsWith('cancel-') ? 560000
    : process.env.HARNIQO_SMOKE_HARNESS_INPUT ? 320000
    : process.env.HARNIQO_SMOKE_HERMES_DRILL || process.env.HARNIQO_SMOKE_STOP_DRILL
      || process.env.HARNIQO_SMOKE_APPROVAL_DRILL || process.env.HARNIQO_SMOKE_MODEL_DRILL ? 330000
    : process.env.HARNIQO_SMOKE_HARNESS_SWITCH ? 400000
    : harness ? (process.env.HARNIQO_SMOKE_HARNESS_FOLLOWUP_PROMPT !== undefined ? 280000 : 160000) : 35000;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
  let prompted = false;
  child.stdout.on('data', (chunk) => {
    output = (output + chunk.toString()).slice(-131072);
    if (decision && !prompted) {
      const confirmation = /^HARNIQO_DRILL_CONFIRM=((?:allow|deny) [a-f0-9-]{36} [a-f0-9-]{36})\r?\n/m.exec(output);
      if (confirmation) {
        prompted = true;
        console.error('确认隔离测试文件 result.txt 的本次操作，请输入以下内容并回车\n' + confirmation[1]);
      }
    }
  });
  let exitCode;
  try { exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }); }
  finally { clearTimeout(timer); }
  const records = output.split(/\r?\n/).filter((line) => line.startsWith('HARNIQO_SMOKE_RESULT='));
  if (timedOut || exitCode !== 0 || records.length !== 1) {
    const failure = records.length === 1 ? JSON.parse(records[0].slice('HARNIQO_SMOKE_RESULT='.length)) : undefined;
    const diagnostic = /^HARNESS_DIALOGUE_SMOKE_FAILED: status=[a-z_]+; runId=(?:[0-9a-f-]{36}|unavailable); runState=[a-z_]+; replyMatched=(?:true|false|unavailable)$/;
    const reason = typeof failure?.error === 'string' && (/^[A-Z0-9_]+(?:: [a-z_]+)?$/.test(failure.error) || diagnostic.test(failure.error))
      ? failure.error : installed ? 'INSTALLED_APP_SMOKE_FAILED' : 'NATIVE_SMOKE_FAILED';
    throw new Error(`Native application failed (exit=${exitCode}, timeout=${timedOut}). ${reason}`);
  }
  result = JSON.parse(records[0].slice('HARNIQO_SMOKE_RESULT='.length));
  if (result.status !== 'passed' || !result.rendered || result.runtime?.isPackaged !== packaged) throw new Error('Native application did not pass smoke');
  for (const key of Object.keys(expected)) if (result.runtime[key] !== expected[key]) throw new Error(`Native package identity differs from expected build: ${key}`);
  if (result.runtime.platform !== process.platform || result.runtime.arch !== process.arch) throw new Error('Native runtime platform or architecture mismatch');
  if (installed) result.installed = installed.evidence;
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  result = { schemaVersion: 1, status: 'failed', error: error instanceof Error ? error.message : String(error) };
  console.error(JSON.stringify(result, null, 2));
  process.exitCode = 1;
} finally {
  try {
    if (receiptPath) { await mkdir(path.dirname(receiptPath), { recursive: true }); await writeFile(receiptPath, JSON.stringify(result, null, 2) + '\n', installed ? {flag:'wx', mode:0o600} : {}); }
  } finally {
    await rm(createdProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const script = fileURLToPath(import.meta.url);
if (process.versions.electron) {
  const { app, BrowserWindow } = electron;
  app.setPath('userData', process.argv[2]);
  app.dock?.hide();
  void app.whenReady().then(async () => {
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
    await window.loadFile(path.join(process.argv[2], 'page/configuration-editor.html'));
    const result = await window.webContents.executeJavaScript('window.configurationEditorRegression()');
    console.log(JSON.stringify(result));
    app.exit(0);
  }).catch(error => {
    console.error(error);
    app.exit(1);
  });
} else {
  const { build } = await import('vite');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'harniqo-configuration-editor-'));
  const root = fileURLToPath(new URL('../tests/renderer/', import.meta.url));
  try {
    await build({ configFile: false, root, base: './', logLevel: 'warn', build: {
      outDir: path.join(directory, 'page'), emptyOutDir: false, target: 'es2023', rolldownOptions: { input: path.join(root, 'configuration-editor.html') },
    } });
    const child = spawn(electron, [script, directory], { stdio: 'inherit', timeout: 30000 });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => { if (signal) console.error('Electron exited with', signal); resolve(code); }); });
    process.exitCode = typeof code === 'number' ? code : 1;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

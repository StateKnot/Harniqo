// Disposable loopback API for the M8-03 submit/restart exercise. The parent
// controls process lifetime. No failure switch is installed in the service.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createControlPlane } from './discovery.ts';
import { loadWorkbench } from './workbench-runtime.ts';

assert.ok(process.send);
process.once('disconnect', () => process.exit(1));
const [{ phase, discovery, configPath, urlPath, assetsFile, temp, certPath, keyPath }] = await once(process, 'message');
assert.ok(['before', 'after', 'restart'].includes(phase));
const options = await loadWorkbench(discovery, configPath, urlPath, assetsFile, temp);
const tls = { key: await readFile(keyPath), cert: await readFile(certPath) };
const server = createControlPlane(discovery, tls, {
  ...options,
  async reserveAndEnqueue(tx, pending) {
    await options.reserveAndEnqueue(tx, pending);
    if (phase === 'before') {
      // Remain inside the transaction after the last write.
      process.send!({ phase, runId: pending.runId });
      await new Promise<never>(() => {});
    }
  },
});
if (phase === 'after') server.addHook('onSend', async (request, reply, payload) => {
  if (request.method === 'POST' && request.url.endsWith('/runs') && reply.statusCode === 202) {
    assert.equal(reply.raw.headersSent, false);
    process.send!({ phase, receipt: JSON.parse(String(payload)) });
    await new Promise<never>(() => {});
  }
  return payload;
});
assert.equal(await options.ready?.(), true);
await server.listen({ host: '127.0.0.1', port: 10087 });
process.once('SIGTERM', async () => {
  await server.close();
  process.exit(0);
});
process.send('ready');

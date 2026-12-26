// Disposable external-site qualification. Forward signed requests and real
// SeaweedFS bytes, pausing one GET until the control plane closes it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export async function qualifyDownload(site) {
  const config = JSON.parse(await readFile(site + '/assets.json', 'utf8'));
  assert.equal(config.endpoint, 'http://127.0.0.1:10090');
  const path = site + '/proxied-assets.json';
  await writeFile(path, JSON.stringify({ ...config, endpoint: 'http://127.0.0.1:10089' }), { mode: 0o600, flag: 'wx' });
  const directory = site + '/downloads';
  await mkdir(directory);
  const destination = directory + '/saved.txt';
  const source = site + '/input.txt';
  const bytes = Buffer.from('Harniqo input snapshot\n'.repeat(32768));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const original = 'Existing local file';
  const calls = [];
  let armed = false, reads = 0, closedAt, pending, staged, contentUrl;
  const proxy = createServer((incoming, outgoing) => {
    const upstream = request({ host: '127.0.0.1', port: 10090, method: incoming.method,
      path: incoming.url, headers: incoming.headers }, result => {
      result.once('error', () => outgoing.destroy());
      outgoing.writeHead(result.statusCode, result.headers);
      if (!armed || incoming.method !== 'GET' || result.statusCode !== 200) return result.pipe(outgoing);
      reads++;
      // Send several separate chunks so the integrity reader can release
      // a prefix while holding the final chunk for hash verification.
      let sent = 0;
      const timer = setInterval(() => {
        const part = result.read(4096);
        if (!part) return;
        outgoing.write(part);
        if (++sent === 4) clearInterval(timer);
      }, 50);
      outgoing.once('close', () => {
        clearInterval(timer);
        closedAt = performance.now();
        result.destroy();
      });
    });
    upstream.once('error', () => outgoing.destroy());
    incoming.once('aborted', () => upstream.destroy());
    incoming.pipe(upstream);
  });
  proxy.listen(10089, '127.0.0.1');
  await once(proxy, 'listening');
  return {
    path,
    close() { proxy.close(); proxy.closeAllConnections(); },
    async choose(client, deployment) {
      await writeFile(source, bytes);
      const selected = await client.chooseFiles(deployment, async () => [source]);
      assert.ok(selected.ok && selected.files.length === 1);
      await writeFile(source, 'Changed after selection');
      return selected.files.map(file => file.handle);
    },
    async download(url, init) {
      const response = await fetch(url, init);
      if (armed) {
        const headers = new Headers(init.headers);
        contentUrl ??= url.href;
        assert.equal(url.href, contentUrl);
        calls.push([response.status, headers.get('range'), headers.get('if-range')]);
      }
      return response;
    },
    async begin(client, run) {
      const inputs = await client.inputs(run);
      assert.ok(inputs.ok && inputs.files.length === 1);
      const file = inputs.files[0];
      assert.equal(file.sha256, sha256);
      const save = () => client.saveArtifact(run, file.id, async (_, input) => {
        assert.equal(input, true);
        return destination;
      }, { snapshotId: file.snapshotId, sha256 });
      assert.deepEqual(await save(), { ok: true, saved: true });
      assert.ok(bytes.equals(await readFile(destination)));
      console.log('PASS unchanged selected snapshot, verified desktop save of ' + bytes.length + ' bytes');
      await writeFile(destination, original);
      armed = true;
      pending = save().then(result => ({ result, at: performance.now() }));
      const deadline = performance.now() + 3000;
      while (performance.now() < deadline) {
        await delay(25);
        const temp = (await readdir(directory)).find(name => name.startsWith('.harniqo-download-'));
        if (!temp) continue;
        const part = await readFile(directory + '/' + temp + '/content').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!part?.length) continue;
        assert.ok(part.length < bytes.length && part.equals(bytes.subarray(0, part.length)));
        staged = part.length;
        return;
      }
      assert.fail('No partial desktop download');
    },
    async verify(withdrawn, token) {
      const { result, at } = await Promise.race([pending, delay(5000, {}, { ref: false })]);
      assert.deepEqual(result, { ok: false, error: 'access_denied' });
      assert.ok(closedAt >= withdrawn && at >= withdrawn && Math.max(closedAt, at) - withdrawn < 5000);
      assert.equal(calls.length, 2);
      const offset = Number(/^bytes=(\d+)-$/.exec(calls[1][1])?.[1]);
      assert.ok(offset >= staged && offset <= 16384);
      assert.deepEqual(calls, [[200, null, null], [403, 'bytes=' + offset + '-', '"' + sha256 + '"']]);
      const denied = await fetch(contentUrl, { headers: { authorization: 'Bearer ' + token },
        redirect: 'error', signal: AbortSignal.timeout(3000) });
      assert.equal(denied.status, 403);
      await denied.body.cancel();
      assert.equal(reads, 1);
      assert.deepEqual(await readdir(directory), ['saved.txt']);
      assert.equal(await readFile(destination, 'utf8'), original);
      console.log('PASS storage closed in ' + Math.ceil(closedAt - withdrawn) + ' ms, desktop denied in ' +
        Math.ceil(at - withdrawn) + ' ms, staged ' + staged + ' bytes, resume from ' + offset +
        ' and full retry denied, original unchanged, staging removed');
    },
  };
}

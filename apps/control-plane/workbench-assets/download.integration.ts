import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';

// The workbench fixture publishes a tiny, known file. Intercept only its GET
// responses, keeping the actual S3 client, authorization and HTTPS path intact.
export function downloadProbe(expected: Buffer) {
  let fault: 'stall' | 'missing' | 'damaged' | undefined;
  let reads = 0;
  const storageClosed = Promise.withResolvers<void>();

  function send(response: ServerResponse, bytes: Buffer) {
    assert.deepEqual(bytes, expected);
    reads++;
    if (fault === 'missing') {
      response.writeHead(404, { 'content-type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
    if (fault === 'stall') {
      // More than one chunk is needed: the proxy withholds the final chunk
      // for integrity validation. Never end the body from the storage side.
      let offset = 0;
      const timer = setInterval(() => {
        response.write(bytes.subarray(offset, offset + 4));
        offset += 4;
        if (offset >= bytes.length / 2) clearInterval(timer);
      }, 50);
      response.once('close', () => { clearInterval(timer); storageClosed.resolve(); });
    } else {
      const damaged = Buffer.from(bytes);
      damaged[bytes.length - 1] = damaged[bytes.length - 1]! ^ 1;
      response.end(damaged);
    }
  }

  async function verify(url: string, token: string, etag: string, revoke: () => Promise<void>) {
    const headers = { authorization: 'Bearer ' + token, 'if-range': etag, range: 'bytes=0-' };
    const signal = AbortSignal.timeout(12_000);
    try {
      fault = 'stall';
      const active = await fetch(url, { headers, signal });
      assert.equal(active.status, 206);
      assert.equal(active.headers.get('etag'), etag);
      const reader = active.body!.getReader();
      const first = await reader.read();
      assert.ok(first.value?.length && first.value.length < expected.length);
      assert.deepEqual(Buffer.from(first.value), expected.subarray(0, first.value.length));
      await revoke();
      const started = performance.now();
      const deadline = AbortSignal.timeout(5000);
      deadline.addEventListener('abort', () => storageClosed.reject(new Error('storage did not close')), { once: true });
      const [,, resume] = await Promise.all([
        assert.rejects(async () => {
          while (!(await reader.read()).done) { /* drain bytes already in flight */ }
        }, { name: 'TypeError' }),
        storageClosed.promise,
        fetch(url, { headers: { ...headers, range: 'bytes=' + first.value.length + '-' }, signal }),
      ]);
      const elapsed = Math.ceil(performance.now() - started);
      assert.ok(elapsed < 5000, 'active download must close within the revocation window');
      assert.equal(resume.status, 403);
      assert.partialDeepStrictEqual(await resume.json(), { code: 'FORBIDDEN' });
      assert.equal(reads, 1, 'revoked resume must not reach object storage');
      console.log(JSON.stringify({ scope: 'AC-31', partial: first.value.length, revokedResume: resume.status,
        storageClosed: true, downloadClosedMs: elapsed }));
    } finally {
      fault = undefined;
    }
  }

  async function verifyIntegrity(url: string, token: string) {
    try {
      for (fault of ['missing', 'damaged'] as const) {
        const response = await fetch(url, { headers: { authorization: 'Bearer ' + token, range: 'bytes=0-3' },
          signal: AbortSignal.timeout(5000) });
        assert.equal(response.status, 503, fault);
        assert.partialDeepStrictEqual(await response.json(), { code: 'UPSTREAM_UNAVAILABLE', retry_class: 'idempotent_transport' });
        for (const header of ['content-disposition', 'content-range', 'etag', 'accept-ranges']) {
          assert.equal(response.headers.get(header), null, header);
        }
      }
      console.log(JSON.stringify({ scope: 'AC-31', missing: 503, corruptionOutsideRange: 503 }));
    } finally {
      fault = undefined;
    }
  }
  return { active: () => fault !== undefined, send, verify, verifyIntegrity };
}

import assert from 'node:assert/strict';

// Reads the real wire bytes, including comment frames, across arbitrary TLS chunks.
export async function openEventProbe(url: string, bearer: string, lastId?: string, deadline = AbortSignal.timeout(12_000), onFrame?: () => void) {
  const response = await fetch(url, {
    headers: {
      accept: 'text/event-stream', authorization: 'Bearer ' + bearer,
      ...(lastId !== undefined && { 'last-event-id': lastId }),
    },
    signal: deadline, redirect: 'error', cache: 'no-store',
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/u);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function frame() {
    let boundary: number;
    while ((boundary = buffer.indexOf('\n\n')) === -1) {
      const { done, value } = await reader.read();
      if (done) return null;
      buffer += value;
      assert.ok(buffer.length <= 1024 * 1024);
    }
    const result = buffer.slice(0, boundary);
    buffer = buffer.slice(boundary + 2);
    onFrame?.();
    return result;
  }
  assert.equal(await frame(), ': connected');
  return {
    async event() {
      for (;;) {
        const next = await frame();
        assert.notEqual(next, null);
        if (next === ': heartbeat') continue;
        const matches = /^id: ([1-9]\d*)\ndata: (.+)$/su.exec(next!);
        assert.ok(matches, 'complete SSE event with a persisted ID');
        const data = JSON.parse(matches[2]!);
        assert.equal(data.seq, Number(matches[1]));
        return data;
      }
    },
    async expectClosed() {
      for (;;) {
        let next;
        try { next = await frame(); }
        catch (error) {
          assert.ok(!deadline.aborted && error instanceof TypeError, 'server closed before the test timeout');
          break;
        }
        if (next === null) break;
        assert.equal(next, ': heartbeat', 'closed stream must not disclose an event');
      }
    },
    close: () => reader.cancel(),
  };
}

export async function verifyStreamShutdown(url: string, bearer: string, closeServer: () => Promise<void>) {
  const probes = [];
  try {
    for (let index = 0; index < 16; index++) probes.push(await openEventProbe(url, bearer));
    const throttled = await fetch(url, {
      headers: { authorization: 'Bearer ' + bearer }, signal: AbortSignal.timeout(3000),
    });
    assert.equal(throttled.status, 429);
    assert.partialDeepStrictEqual(await throttled.json(), { code: 'QUOTA_EXCEEDED' });
    const started = performance.now();
    await Promise.all([closeServer(), ...probes.map(probe => probe.expectClosed())]);
    assert.ok(performance.now() - started < 5000, 'shutdown releases active streams');
  } finally {
    await Promise.allSettled(probes.map(probe => probe.close()));
  }
}

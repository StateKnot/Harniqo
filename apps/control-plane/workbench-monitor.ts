import { createServer } from 'node:http';
import { once } from 'node:events';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

// The workbench can sit behind a loopback proxy. Do not infer operator access
// from the client IP or add monitoring routes to its public listener.
export function apiMonitor(api: FastifyInstance, directory: string, ready: () => Promise<boolean>) {
  const requests = new Map<string, { count:number; seconds:number }>();
  api.addHook('onResponse', async (request, reply) => {
    const method = request.method === 'GET' ? 'read' : 'other';
    const status = Math.floor(reply.statusCode / 100);
    const labels = 'operation="' + method + '",status="' + status + 'xx"';
    const sample = requests.get(labels) ?? {count:0, seconds:0};
    sample.count++;
    sample.seconds += reply.elapsedTime / 1000;
    requests.set(labels, sample);
  });

  let checking: Promise<boolean> | undefined;
  function check() {
    checking ??= Promise.resolve().then(ready).catch(() => false).finally(() => { checking = undefined; });
    return checking;
  }

  const monitor = createServer({headersTimeout:3000, requestTimeout:5000, keepAliveTimeout:1000}, async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Connection','close');
    res.setHeader('Content-Type','text/plain; charset=utf-8');
    if (req.method !== 'GET' || !['/healthz','/readyz','/metrics'].includes(req.url ?? '')) {
      res.writeHead(404).end();
      return;
    }
    if (req.url === '/healthz') { res.end('ok\n'); return; }
    let deadline: NodeJS.Timeout | undefined;
    const available = await Promise.race([check(), new Promise<boolean>(resolve => {
      deadline = setTimeout(() => resolve(false), 2500);
    })]);
    clearTimeout(deadline);
    if (req.url === '/readyz') {
      res.writeHead(available ? 200 : 503).end(available ? 'ready\n' : 'unavailable\n');
      return;
    }
    res.setHeader('Content-Type','text/plain; version=0.0.4; charset=utf-8');
    const lines = ['# TYPE harniqo_api_ready gauge', 'harniqo_api_ready ' + Number(available),
      '# TYPE harniqo_api_requests_total counter'];
    for (const [labels,value] of requests) lines.push('harniqo_api_requests_total{'+labels+'} '+value.count);
    lines.push('# TYPE harniqo_api_request_duration_seconds_total counter');
    for (const [labels,value] of requests) lines.push('harniqo_api_request_duration_seconds_total{'+labels+'} '+value.seconds);
    res.end(lines.join('\n') + '\n');
  });
  monitor.maxConnections = 8;
  api.addHook('preClose', async () => {
    if (!monitor.listening) return;
    const closed = once(monitor,'close');
    monitor.close();
    monitor.closeAllConnections();
    await closed;
  });
  return async () => {
    const path = join(directory,'monitor.sock');
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
        await realpath(directory) !== directory || Buffer.byteLength(path) > 100)
      throw new Error('invalid_monitor_directory');
    monitor.listen(path);
    await once(monitor,'listening');
  };
}

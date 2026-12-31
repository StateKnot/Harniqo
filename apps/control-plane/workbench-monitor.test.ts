import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request } from 'node:http';
import { chmod, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import { apiMonitor } from './workbench-monitor.ts';

test('only the private socket reports health, dependency failure and bounded API metrics', async t => {
  const directory = await mkdtemp(join(await realpath('/tmp'),'hq-monitor-'));
  const socketPath = join(directory,'monitor.sock');
  const server = Fastify();
  t.after(async () => {
    await server.close();
    await rm(directory,{recursive:true,force:true});
  });
  let healthy = true;
  const start = apiMonitor(server,directory,async () => {
    if (!healthy) throw Error('database credentials must never appear');
    return true;
  });
  server.get('/projects/:id',(_,reply)=>reply.code(403).send({error:'denied'}));
  const read = (path:string, method='GET') => new Promise<{status:number; body:string}>((resolve,reject) => {
    request({socketPath,path,method},response => {
      let body = '';
      response.setEncoding('utf8').on('data',chunk=>{body+=chunk;});
      response.on('end',()=>resolve({status:response.statusCode!,body}));
    }).on('error',reject).end();
  });
  await chmod(directory,0o755);
  await assert.rejects(start,/invalid_monitor_directory/);
  await chmod(directory,0o700);
  await start();
  assert.equal((await server.inject({url:'/metrics'})).statusCode,404);
  await server.inject({url:'/projects/private?prompt=confidential',headers:{authorization:'Bearer token'}});
  assert.equal((await read('/readyz')).status,200);
  healthy = false;
  assert.deepEqual(await read('/readyz'),{status:503,body:'unavailable\n'});
  assert.equal((await read('/healthz')).status,200);
  assert.equal((await read('/metrics','POST')).status,404);
  assert.equal((await read('/metrics?include=raw')).status,404);
  const metrics = await read('/metrics');
  assert.equal(metrics.status,200);
  assert.match(metrics.body,/harniqo_api_ready 0\n/);
  assert.match(metrics.body,/harniqo_api_requests_total\{operation="read",status="4xx"\} 2\n/);
  assert.doesNotMatch(metrics.body,/private|confidential|token|credentials/);
  await server.close();
  await assert.rejects(lstat(socketPath),{code:'ENOENT'});
});

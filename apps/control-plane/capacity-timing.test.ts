import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { registerCapacityTiming } from './capacity-timing.ts';

test('timing records use server IDs, finished responses and fixed categories only', async t => {
  const server = Fastify();
  t.after(() => server.close());
  const lines:string[] = [];
  registerCapacityTiming(server, line => lines.push(line));
  server.get('/v1/organizations/:organizationId/projects/:projectId/runs/:runId', async (_,reply) => {
    await new Promise(resolve => setTimeout(resolve,12));
    return reply.code(403).send({error:'denied'});
  });
  const url = '/v1/organizations/tenant/projects/sensitive/runs/private?param=secret';
  const headers = {'x-harniqo-measure':'1',authorization:'Bearer confidential','x-harniqo-sample':'injected'};
  await server.inject({url});
  await server.inject({url:'/unknown',headers});
  const sampled = await server.inject({url,headers});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lines.length,1);
  const sample = JSON.parse(lines[0]!);
  assert.equal(sample.id,sampled.headers['x-harniqo-sample']);
  assert.match(sample.id,/^[a-f0-9-]{36}$/);
  assert.ok(sample.ms >= 8);
  assert.deepEqual(sample,{id:sample.id, ms:sample.ms, kind:'api_duration', status:403, category:'snapshot'});
});

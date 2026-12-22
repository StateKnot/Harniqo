import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const run = '/v1/organizations/:organizationId/projects/:projectId/runs/:runId';
const routes = new Map([
  ['/v1/workbench/tasks', 'tasks'],
  ['/v1/workbench/deployments', 'deployments'],
  [run, 'snapshot'],
  [run + '/events', 'events'],
]);

// Enabled only on an isolated load-test replica. Record the response finish, not
// the handler's return time. Neither the caller nor the URL supplies a log field.
export function registerCapacityTiming(server: FastifyInstance, write: (line: string) => void) {
  const samples = new WeakMap<FastifyRequest, {id:string; category:string}>();
  server.addHook('onRequest', async (request, reply) => {
    if (request.method !== 'GET' || request.headers['x-harniqo-measure'] !== '1') return;
    const category = routes.get(request.routeOptions.url ?? '');
    if (!category) return;
    const id = randomUUID();
    samples.set(request, {id, category});
    reply.header('x-harniqo-sample', id);
  });
  server.addHook('onResponse', async (request, reply) => {
    const sample = samples.get(request);
    if (sample) write(JSON.stringify({kind:'api_duration', ...sample, status:reply.statusCode, ms:reply.elapsedTime}));
  });
}

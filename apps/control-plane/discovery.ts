import { registerCapacityTiming } from './capacity-timing.ts';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { authenticationDiscoveryNotConfigured, authenticationDiscoveryPath, parseAuthenticationDiscovery } from '@harniqo/contracts';
import type { WorkbenchOptions } from './workbench-routes.ts';

export function createControlPlane(
  discovery: unknown,
  tls: { key: Buffer; cert: Buffer } | null,
  workbench?: WorkbenchOptions,
  capacityLog?: (line: string) => void,
) {
  if (workbench && !tls) throw new Error('workbench_tls_required');
  const metadata = discovery === undefined && tls === null ? undefined : parseAuthenticationDiscovery(discovery);
  const server = Fastify({
    ...(tls ? { https: { ...tls, minVersion: 'TLSv1.2' } } : {}),
    genReqId: () => randomUUID(), requestIdHeader: false,
    logger: false, trustProxy: false, exposeHeadRoutes: false,
    requestTimeout: 120_000, connectionTimeout: 10_000, keepAliveTimeout: 5000,
  });
  server.get(authenticationDiscoveryPath, (_request, reply) => {
    reply.type('application/json').header('cache-control', 'no-store');
    if (metadata === undefined) return reply.code(503).send({ error: authenticationDiscoveryNotConfigured });
    return reply.send(metadata);
  });
  server.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not_found' }));
  if (workbench) server.register(async instance => {
    if (capacityLog) registerCapacityTiming(instance, capacityLog);
    const { registerWorkbench } = await import('./workbench-routes.ts');
    await registerWorkbench(instance, workbench);
  });
  return server;
}

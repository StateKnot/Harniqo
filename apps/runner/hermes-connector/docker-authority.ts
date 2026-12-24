import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { lstat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { HermesAdapter } from '../../../packages/adapters/hermes/adapter.ts';
import {
  HermesConnectorError, parseAssignmentIdentity, sameAssignment,
} from '../../control-plane/workbench-connector/protocol.ts';
import type { AssignmentIdentity } from '../../control-plane/workbench-execution/index.ts';
import type { ConnectorAuthority } from './index.ts';
import { startDockerDeadline } from './deadline.ts';
import type { DeadlineGuard } from './deadline.ts';

const execute = promisify(execFile);
const containerIdPattern = /^[0-9a-f]{64}$/u;
const imageIdPattern = /^sha256:[0-9a-f]{64}$/u;
// Docker's classic store reports the config ID, its containerd store can
// return the manifest ID. Only this exact linux/amd64 release is admitted.
export const openClawImages=[
  'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad',
  'sha256:27b4542156d3701cbfd013c538ec2548545973c13cc714144350ae80125d425c',
] as const;
export const octopImage='sha256:8dbb51439f4ff7597352035e30e7d0099e3ba6e143fd538c9a2f4a4cd0f932c7';
export const openCodeImage='sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c';
const labelKeys = {
  organizationId: 'org.harniqo.organization-id',
  projectId: 'org.harniqo.project-id',
  workspaceId: 'org.harniqo.workspace-id',
  runtimeInstanceId: 'org.harniqo.runtime-instance-id',
} as const;

import { gatewayEnvironment, verifyMaterialization } from './configuration.ts';
import type { MaterializedConfiguration } from './configuration.ts';

export type DockerHermesAuthorityOptions = {
  octop?: import('../../../packages/adapters/octop/adapter.ts').OctopAdapter;
  opencode?: import('../../../packages/adapters/opencode/adapter.ts').OpenCodeAdapter;
  openclaw?: import('../../../packages/adapters/openclaw/adapter.ts').OpenClawAdapter;
  assignment: AssignmentIdentity;
  expiresAt: number;
  containerId: string;
  imageId: string;
  nativeOrigin: string;
  nativeToken: string;
  nativeTokenFile?: string;
  deadlineDirectory: string;
  workspaceDirectory?: string;
  awaitStart?: boolean;
  // Reconstruct stop control from a persisted grant without renewing execution.
  stopOnly?: boolean;
  configurationProfile?: MaterializedConfiguration;
  workspaceGateway?: boolean;
  runDeadlineMs?: number;
  dockerBinary?: string;
  servedModelReceipt?: (assignment: Readonly<AssignmentIdentity>, nativeRunId: string, signal: AbortSignal) => Promise<string | undefined>;
};

export type ContainerState = { id: string; image: string; running: boolean; pid: number; configurationSha256?: string };

export function createDockerHermesAuthority(options: DockerHermesAuthorityOptions): ConnectorAuthority & {
  inspectRuntime(signal: AbortSignal): Promise<ContainerState>;
  prepareDeadline(): Promise<DeadlineGuard>;
} {
  const assignment = Object.freeze(parseAssignmentIdentity(options.assignment));
  const origin = URL.parse(options.nativeOrigin);
  if (process.platform !== 'linux' || !containerIdPattern.test(options.containerId) || !imageIdPattern.test(options.imageId)
    || (options.octop && (options.opencode || options.openclaw || options.imageId!==octopImage || !options.workspaceDirectory
      || options.configurationProfile || options.workspaceGateway || Number(origin?.port)!==options.octop.identity.port))
    || (options.opencode && (options.openclaw || options.imageId!==openCodeImage || !options.workspaceDirectory
      || options.configurationProfile || options.workspaceGateway))
    || (options.openclaw && !openClawImages.some(id=>id===options.imageId))
    || !Number.isSafeInteger(options.expiresAt) || options.expiresAt <= 0
    || (!options.stopOnly && options.expiresAt <= Date.now())
    || options.expiresAt > Date.now() + 120_000
    || !origin || !/^http:\/\/127\.0\.0\.1:\d{5}\/?$/u.test(options.nativeOrigin)
    || origin.pathname !== '/' || Number(origin.port) < 10000 || Number(origin.port) > 10100
    || !/^[\x21-\x7e]{32,1024}$/u.test(options.nativeToken)
    || typeof options.deadlineDirectory !== 'string'
    || (options.dockerBinary !== undefined && !/^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/u.test(options.dockerBinary))) {
    throw new HermesConnectorError('invalid_configuration');
  }
  const containerId = options.containerId;
  const expectedImage = options.imageId;
  const expiresAt = options.expiresAt;
  const docker = options.dockerBinary ?? '/usr/bin/docker';
  let guardPromise: Promise<DeadlineGuard> | undefined;
  const deadlineGuard = () => guardPromise ??= startDockerDeadline(options.deadlineDirectory, {
    assignment, containerId, imageId: expectedImage, expiresAt, dockerBinary: docker,
    ...(options.awaitStart ? { awaitStart: true } : {}),
  });
  const dedicated=options.octop ?? options.opencode ?? options.openclaw;
  const native = dedicated ?? new HermesAdapter({ origin: origin.origin, token: options.nativeToken, timeoutMs: 5000 });
  const nativeToken = options.nativeToken;
  const hostPort = origin.port;
  const labels = Object.entries(labelKeys).map(([field, label]) =>
    `"${field}":{{json (index .Config.Labels "${label}")}}`).join(',');
  const format = `{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},`
    + `"pid":{{json .State.Pid}},"startedAt":{{json .State.StartedAt}},"readonly":{{json .HostConfig.ReadonlyRootfs}},`
    + `"nanoCpus":{{json .HostConfig.NanoCpus}},"memory":{{json .HostConfig.Memory}},"swap":{{json .HostConfig.MemorySwap}},`
    + `"restart":{{json .HostConfig.RestartPolicy.Name}},`
    + `"pidMode":{{json .HostConfig.PidMode}},"ipcMode":{{json .HostConfig.IpcMode}},`
    + `"capAdd":{{json .HostConfig.CapAdd}},"capDrop":{{json .HostConfig.CapDrop}},`
    + `"devices":{{json .HostConfig.Devices}},"securityOpt":{{json .HostConfig.SecurityOpt}},`
    + `"privileged":{{json .HostConfig.Privileged}},"mounts":{{json .Mounts}},"filesVersion":{{json (index .Config.Labels "org.harniqo.file-protocol")}},`
    + (options.octop ? '"logDriver":{{json .HostConfig.LogConfig.Type}},' : '')
    + (dedicated ? '"deviceId":{{json (index .Config.Labels "org.harniqo.device-id")}},'
      + '"modelDigest":{{json (index .Config.Labels "org.harniqo.model-sha256")}},'
      + '"networkId":{{json (index .Config.Labels "org.harniqo.network-id")}},'
      + '"networks":{{json .NetworkSettings.Networks}},'
      + '"network":{{json .HostConfig.NetworkMode}},"ports":{{json .HostConfig.PortBindings}},'
      + '"publishAll":{{json .HostConfig.PublishAllPorts}},' : '')
    + (options.configurationProfile || dedicated ? '"entrypoint":{{json .Config.Entrypoint}},"cmd":{{json .Config.Cmd}},'
      + '"environment":{{json .Config.Env}},"workdir":{{json .Config.WorkingDir}},"user":{{json .Config.User}},'
      + '"tmpfs":{{json .HostConfig.Tmpfs}},' : '')
    + `"published":{{json (index .HostConfig.PortBindings "${options.openclaw ? 18789 : options.opencode ? 4096 : options.octop ? 10014 : 8642}/tcp")}},"labels":{${labels}}}`;

  async function inspect(signal: AbortSignal): Promise<ContainerState> {
    let output: string;
    try {
      ({ stdout: output } = await execute(docker, ['--host', 'unix:///var/run/docker.sock', 'container', 'inspect', '--format', format, containerId], {
        timeout: 5000, maxBuffer: 64 * 1024, signal, encoding: 'utf8',
      }));
    } catch { throw new HermesConnectorError('unavailable'); }
    let value: Record<string, unknown>;
    try { value = JSON.parse(output) as Record<string, unknown>; }
    catch { throw new HermesConnectorError('unavailable'); }
    const assignedLabels = value.labels as Record<string, unknown> | null;
    const mounts = value.mounts as { Source?: string; Destination?: string; Type?: string; RW?:boolean }[] | null;
    const published = value.published as { HostIp?: string; HostPort?: string }[] | null;
    const capDrop = value.capDrop as string[] | null;
    const securityOpt = value.securityOpt as string[] | null;
    if (value.id !== containerId || value.image !== expectedImage || value.readonly !== true || value.privileged !== false
      || value.restart !== 'no'
      || typeof value.running !== 'boolean' || !Number.isSafeInteger(value.pid) || Number(value.pid) < 0
      || value.pidMode !== '' || !['private', 'none'].includes(String(value.ipcMode))
      || (value.capAdd !== null && (!Array.isArray(value.capAdd) || value.capAdd.length !== 0))
      || (value.devices !== null && (!Array.isArray(value.devices) || value.devices.length !== 0))
      || !Array.isArray(capDrop) || !capDrop.some(item => item.toUpperCase() === 'ALL')
      || !Array.isArray(securityOpt) || !securityOpt.some(item => item === 'no-new-privileges' || item === 'no-new-privileges=true')
      || !assignedLabels || !Object.keys(labelKeys).every(field => assignedLabels[field] === assignment[field as keyof typeof labelKeys])
      || !Array.isArray(mounts) || mounts.some(mount => mount.Source?.endsWith('.sock') || mount.Destination?.endsWith('.sock')
        || mount.Destination === '/var/run' || mount.Destination === '/run' || mount.Destination === '/'
        || mount.Source === '/' || mount.Source === '/var/run' || mount.Source === '/run')
      || !Array.isArray(published) || published.length !== 1
      || published[0]?.HostIp !== '127.0.0.1' || published[0]?.HostPort !== hostPort) {
      throw new HermesConnectorError('access_denied');
    }
    if (options.workspaceDirectory) {
      const workspace = mounts.filter(mount => mount.Destination === '/data/workspace');
      if (value.filesVersion !== '1' || workspace.length !== 1 || workspace[0]?.Type !== 'bind' || workspace[0]?.Source !== options.workspaceDirectory) {
        throw new HermesConnectorError('access_denied');
      }
    }
    for (const mount of mounts) {
      if (mount.Type === 'tmpfs') continue;
      if (mount.Type !== 'bind' || typeof mount.Source !== 'string') throw new HermesConnectorError('access_denied');
      const source = await lstat(mount.Source);
      if (!source.isFile() && !source.isDirectory()) throw new HermesConnectorError('access_denied');
    }
    if (options.openclaw && !options.stopOnly) {
      if (!options.workspaceDirectory) throw new HermesConnectorError('access_denied');
      // Hermes-only workspace images omit all OpenClaw runtime modules.
      const {verifyOpenClawRuntime}=await import('./openclaw-runtime.ts');
      await verifyOpenClawRuntime(value,options.workspaceDirectory,options.openclaw,options.nativeToken);
    }
    if (options.octop && !options.stopOnly) {
      const {verifyOctopRuntime}=await import('./octop-runtime.ts');
      await verifyOctopRuntime(value,options.workspaceDirectory!,options.octop,options.nativeToken);
    }
    if (options.opencode && !options.stopOnly) {
      const {verifyOpenCodeRuntime}=await import('./opencode-runtime.ts');
      await verifyOpenCodeRuntime(value,options.workspaceDirectory!,options.opencode.model,options.nativeToken);
    }
    if ((options.configurationProfile || dedicated) && !options.stopOnly) {
      // Reject entrypoint/argument/env overrides that could bypass the pinned
      // image's model reader. Keep all Docker output private to this process.
      const image = await execute(docker, ['--host','unix:///var/run/docker.sock','image','inspect','--format',
        '{{json .Config.Env}}', expectedImage], { timeout:3000, maxBuffer:32768, encoding:'utf8', signal });
      const env = JSON.parse(image.stdout) as unknown;
      if (options.workspaceGateway && Array.isArray(env)) env.push(...gatewayEnvironment);
      if (!Array.isArray(env) || !Array.isArray(value.environment)
          || JSON.stringify(env.sort()) !== JSON.stringify(value.environment.sort())) {
        throw new HermesConnectorError('access_denied');
      }
      if (!dedicated && (JSON.stringify(value.entrypoint) !== JSON.stringify(['/opt/hermes/.venv/bin/python','/opt/harniqo/entrypoint.py'])
          || (value.cmd !== null && JSON.stringify(value.cmd) !== '[]') || value.workdir !== '/data/workspace'
          || typeof value.user !== 'string' || !/^[1-9][0-9]*(?::[1-9][0-9]*)?$/u.test(value.user)
          || !value.tmpfs || typeof value.tmpfs !== 'object' || Object.keys(value.tmpfs).some(key => key !== '/tmp'))) {
        throw new HermesConnectorError('access_denied');
      }
    }
    let digest: string | undefined;
    if (options.configurationProfile && !options.stopOnly) {
      const {workspaceDirectory,nativeTokenFile}=options;
      if (!workspaceDirectory || !nativeTokenFile) throw new HermesConnectorError('invalid_configuration');
      digest=await verifyMaterialization(options.configurationProfile,assignment,value,options.runDeadlineMs ?? 0,
        {workspaceDirectory,nativeTokenFile},options.workspaceGateway);
    }
    return { id: containerId, image: expectedImage, running: value.running, pid: Number(value.pid), ...(digest ? { configurationSha256: digest } : {}) };
  }

  function inGrant(actual: Readonly<AssignmentIdentity>, signal: AbortSignal): boolean {
    signal.throwIfAborted();
    return !options.stopOnly && actual.configurationSha256 === options.configurationProfile?.configurationSha256 && sameAssignment(assignment, actual) && Date.now() < expiresAt;
  }

  async function stopContainer(signal: AbortSignal) {
    const container = await inspect(signal);
    if (container.running) {
      try {
        await execute(docker, ['--host', 'unix:///var/run/docker.sock', 'container', 'stop', '--time', '5', containerId], {
          timeout: 8000, maxBuffer: 1024, signal, encoding: 'utf8',
        });
      } catch { return false; }
    }
    const stopped = await inspect(signal);
    return !stopped.running && stopped.pid === 0;
  }

  return {
    inspectRuntime: inspect,
    prepareDeadline: () => {
      if (options.stopOnly) throw new HermesConnectorError('access_denied');
      return deadlineGuard();
    },
    async authorizeInteraction(actual, signal) {
      if (options.stopOnly || !inGrant(actual, signal) || !(await inspect(signal)).running) return null;
      return this.authorize(actual, signal);
    },
    async authorizeStop(actual, signal) {
      signal.throwIfAborted();
      if (!sameAssignment(assignment, actual)) return null;
      await inspect(signal);
      return { expiresAt: Date.now() + 30_000 };
    },
    async retireUnstarted(actual, signal) {
      return sameAssignment(assignment, actual) && await stopContainer(signal);
    },
    async requestStop(actual, nativeRunId, signal) {
      signal.throwIfAborted();
      if (!sameAssignment(assignment, actual) || !/^run_[0-9a-f]{32}$/u.test(nativeRunId)) return null;
      if (dedicated && (await inspect(signal)).running) {
        // A native abort is best effort. Only the dedicated host can fence the writer.
        await dedicated.abort(nativeRunId,actual.nativeSessionId,
          AbortSignal.any([signal,AbortSignal.timeout(1500)])).catch(()=>false);
      }
      // The connector verified the persisted native ID and recorded stop intent.
      // This authority only controls the immutable, assigned host container.
      if (!await stopContainer(signal)) return null;
      const servedModel=dedicated?.writerExited(nativeRunId,actual.nativeSessionId);
      return { nativeRunId, writerExited: true, ...(servedModel ? { servedModel } : {}) };
    },
    async authorize(actual, signal) {
      if (!inGrant(actual, signal)) return null;
      const guard = await deadlineGuard();
      const container = await inspect(signal);
      if (container.running && !guard.alive()) return null;
      return Date.now() < expiresAt ? { expiresAt } : null;
    },
    async hasNativeSession(actual, signal) {
      if (!inGrant(actual, signal) || !(await inspect(signal)).running) throw new HermesConnectorError('unavailable');
      if (dedicated) return dedicated.hasNativeSession(actual.nativeSessionId,signal);
      const body = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const outgoing = request(new URL('/api/sessions/' + encodeURIComponent(actual.nativeSessionId), origin), {
          method: 'GET', headers: { authorization: 'Bearer ' + nativeToken, accept: 'application/json' },
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), agent: false, maxHeaderSize: 8192,
        }, async response => {
          try {
            if (response.statusCode === 404) { response.resume(); resolve({ status: 404, text: '' }); return; }
            if (response.statusCode !== 200 || !/^application\/json(?:\s*;|$)/iu.test(response.headers['content-type'] ?? '')) {
              throw new HermesConnectorError('unavailable');
            }
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const item of response) {
              const chunk = Buffer.isBuffer(item) ? item : Buffer.from(item);
              size += chunk.byteLength;
              if (size > 256 * 1024) throw new HermesConnectorError('unavailable');
              chunks.push(chunk);
            }
            if (!response.complete) throw new HermesConnectorError('unavailable');
            resolve({ status: 200, text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)) });
          } catch {
            response.destroy();
            reject(new HermesConnectorError('unavailable'));
          }
        });
        outgoing.once('error', () => reject(new HermesConnectorError('unavailable')));
        outgoing.end();
      });
      if (body.status === 404) return false;
      try {
        const result = JSON.parse(body.text) as { session?: { id?: unknown } };
        return result.session?.id === actual.nativeSessionId;
      } catch { throw new HermesConnectorError('unavailable'); }
    },
    async confirmTerminal(actual, nativeRunId, signal) {
      if (!inGrant(actual, signal)) return null;
      const container = await inspect(signal);
      // The server has already persisted this native terminal result and reply.
      // A stopped immutable container can therefore reconstruct writer proof
      // after the stop receipt was lost without resuming its execution.
      const observed = container.running ? await native.inspect(nativeRunId, actual.nativeSessionId, signal) : undefined;
      if (observed && observed.status !== 'completed' && observed.status !== 'failed') return null;
      let servedModel = await options.servedModelReceipt?.(actual, nativeRunId, signal);
      if (servedModel !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u.test(servedModel) || servedModel.includes('://'))) {
        throw new HermesConnectorError('unavailable');
      }
      if (observed?.model && servedModel && observed.model !== servedModel) throw new HermesConnectorError('identity_mismatch');
      servedModel ??= observed?.model;
      if (!inGrant(actual, signal)) return null;
      if (!await stopContainer(signal)) return null;
      dedicated?.writerExited(nativeRunId,actual.nativeSessionId);
      return { nativeRunId, writerExited: true, ...(servedModel ? { servedModel } : {}) };
    },
  };
}

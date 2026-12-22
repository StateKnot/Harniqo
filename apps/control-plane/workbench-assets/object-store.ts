import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

export interface ObjectStore {
  put(key: string, body: AsyncIterable<Uint8Array>, size: number, sha256: string, signal: AbortSignal): Promise<void>;
  get(key: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
  remove(key: string, signal: AbortSignal): Promise<void>;
  close(): void;
}

export class ObjectStoreError extends Error {
  readonly code: 'invalid_configuration' | 'invalid_object' | 'not_found' | 'conflict' | 'aborted' | 'unavailable';
  constructor(code: ObjectStoreError['code']) {
    super(`Object storage: ${code}`);
    this.name = 'ObjectStoreError';
    this.code = code;
  }
}

interface S3Configuration {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const keyPattern = new RegExp(`^harniqo/${uuid}/${uuid}/${uuid}/${uuid}$`);
const transferTimeoutMs = 10 * 60_000;

function validateKey(key: string): void {
  if (!keyPattern.test(key)) throw new ObjectStoreError('invalid_object');
}

function parseConfiguration(value: unknown): S3Configuration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ObjectStoreError('invalid_configuration');
  const config = value as Record<string, unknown>;
  const required = ['endpoint', 'region', 'bucket', 'accessKeyId', 'secretAccessKey'];
  if (Object.keys(config).some((key) => ![...required, 'sessionToken'].includes(key))
    || required.some((key) => typeof config[key] !== 'string' || !config[key])
    || (config.sessionToken !== undefined && (typeof config.sessionToken !== 'string' || !config.sessionToken))) {
    throw new ObjectStoreError('invalid_configuration');
  }
  const result = config as unknown as S3Configuration;
  const endpoint = new URL(result.endpoint);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash || endpoint.pathname !== '/' || !endpoint.hostname
    || !/^[a-z0-9-]{1,63}$/.test(result.region)
    || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(result.bucket)
    || /\.\.|\.-|-\.|^\d+\.\d+\.\d+\.\d+$/.test(result.bucket)
    || !/^[A-Za-z0-9_+-]{1,256}$/.test(result.accessKeyId)
    || !/^[\x21-\x7e]{1,4096}$/.test(result.secretAccessKey)
    || (result.sessionToken !== undefined && !/^[\x21-\x7e]{1,16384}$/.test(result.sessionToken))) {
    throw new ObjectStoreError('invalid_configuration');
  }
  return { ...result, endpoint: endpoint.origin };
}

/** Credentials are explicit, private deployment configuration; no AWS environment/profile fallback. */
export async function loadS3ObjectStore(privateConfigAbsolutePath: string, options?: { requireHttps: boolean }): Promise<ObjectStore> {
  try {
    if (!isAbsolute(privateConfigAbsolutePath)) throw new ObjectStoreError('invalid_configuration');
    const file = await open(privateConfigAbsolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let config: S3Configuration;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > 64 * 1024
        || (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
        throw new ObjectStoreError('invalid_configuration');
      }
      const buffer = Buffer.alloc(64 * 1024 + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 64 * 1024) throw new ObjectStoreError('invalid_configuration');
      config = parseConfiguration(JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')));
      if (options?.requireHttps && !config.endpoint.startsWith('https:')) throw new ObjectStoreError('invalid_configuration');
    } finally {
      await file.close();
    }
    return createStore(config);
  } catch {
    // Neither configuration contents, endpoint nor SDK errors are safe for API/log output.
    throw new ObjectStoreError('invalid_configuration');
  }
}

function storageError(error: unknown, signal: AbortSignal): ObjectStoreError {
  if (signal.aborted) return new ObjectStoreError('aborted');
  if (error instanceof ObjectStoreError) return error;
  const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata?.httpStatusCode;
  return new ObjectStoreError(status === 404 ? 'not_found' : status === 412 ? 'conflict' : 'unavailable');
}

function createStore(config: S3Configuration): ObjectStore {
  const client = new S3Client({
    endpoint: config.endpoint, region: config.region,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey,
      ...(config.sessionToken === undefined ? {} : { sessionToken: config.sessionToken }) },
    forcePathStyle: true, followRegionRedirects: false, disableS3ExpressSessionAuth: true,
    useFipsEndpoint: false, useDualstackEndpoint: false, useAccelerateEndpoint: false, useArnRegion: false,
    maxAttempts: 1, retryMode: 'standard',
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: {
      connectionTimeout: 10_000, socketTimeout: 30_000, requestTimeout: transferTimeoutMs,
      throwOnRequestTimeout: true,
      httpAgent: new HttpAgent({ keepAlive: true, maxSockets: 32, maxTotalSockets: 32, maxFreeSockets: 8 }),
      httpsAgent: new HttpsAgent({ keepAlive: true, maxSockets: 32, maxTotalSockets: 32, maxFreeSockets: 8 }),
    },
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
  });
  const pending = new Set<AbortController>();
  let closed = false;
  function operation(caller: AbortSignal) {
    if (closed) throw new ObjectStoreError('unavailable');
    const controller = new AbortController();
    const signal = AbortSignal.any([caller, controller.signal]);
    if (signal.aborted) throw new ObjectStoreError('aborted');
    pending.add(controller);
    const timer = setTimeout(() => controller.abort(), transferTimeoutMs);
    timer.unref();
    return { signal, cancel() { controller.abort(); }, dispose() { clearTimeout(timer); pending.delete(controller); } };
  }
  return {
    async put(key, body, size, sha256, caller) {
      validateKey(key);
      if (!Number.isSafeInteger(size) || size < 0 || size > 5 * 1024 ** 3 || !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new ObjectStoreError('invalid_object');
      }
      const op = operation(caller);
      async function* checkedBody() {
        let seen = 0;
        const hash = createHash('sha256');
        for await (const chunk of body) {
          if (!(chunk instanceof Uint8Array) || chunk.byteLength > size - seen) throw new ObjectStoreError('invalid_object');
          seen += chunk.byteLength;
          hash.update(chunk);
          yield chunk;
        }
        if (seen !== size || hash.digest('hex') !== sha256) throw new ObjectStoreError('invalid_object');
      }
      const stream = Readable.from(checkedBody(), { objectMode: false, highWaterMark: 64 * 1024, signal: op.signal });
      const drained = finished(stream, { cleanup: true });
      // A rejection handler is attached before send, including pre-flight serialization failures.
      void drained.catch(() => {});
      try {
        const command = new PutObjectCommand({
          Bucket: config.bucket, Key: key, Body: stream, ContentLength: size,
          ContentType: 'application/octet-stream', ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'),
          IfNoneMatch: '*', Metadata: { sha256 },
        });
        // Sign the caller's exact digest on both HTTP and HTTPS. The streaming reader also verifies it.
        command.middlewareStack.add((next) => async (args) => {
          (args.request as { headers: Record<string, string> }).headers['x-amz-content-sha256'] = sha256;
          return next(args);
        }, { name: 'harniqoPayloadDigest', step: 'build' });
        await Promise.all([client.send(command, { abortSignal: op.signal }), drained]);
      } catch (error) {
        throw storageError(error, op.signal);
      } finally {
        stream.destroy();
        op.cancel();
        op.dispose();
      }
    },
    async get(key, caller) {
      validateKey(key);
      const op = operation(caller);
      let stream: Readable | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const response = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }), { abortSignal: op.signal });
        if (!(response.Body instanceof Readable)) throw new ObjectStoreError('unavailable');
        stream = response.Body;
        const body = stream;
        // Keep cancellation and the total deadline alive after SDK headers have resolved.
        onAbort = () => body.destroy(new ObjectStoreError('aborted'));
        body.on('error', () => {});
        op.signal.addEventListener('abort', onAbort, { once: true });
        body.once('close', () => { op.signal.removeEventListener('abort', onAbort!); op.dispose(); });
        if (op.signal.aborted) { onAbort(); throw new ObjectStoreError('aborted'); }
        const iterator = (async function* () {
          try {
            for await (const chunk of body) {
              if (op.signal.aborted) throw new ObjectStoreError('aborted');
              if (!(chunk instanceof Uint8Array)) throw new ObjectStoreError('unavailable');
              yield chunk;
            }
            if (op.signal.aborted) throw new ObjectStoreError('aborted');
          } catch (error) {
            throw storageError(error, op.signal);
          } finally {
            body.destroy();
            op.signal.removeEventListener('abort', onAbort!);
            op.dispose();
          }
        })();
        return {
          [Symbol.asyncIterator]() { return this; },
          next() { return iterator.next(); },
          async return() {
            // Async-generator finally does not execute if return() precedes the first next().
            body.destroy();
            op.signal.removeEventListener('abort', onAbort!);
            op.dispose();
            return iterator.return(undefined);
          },
        } satisfies AsyncIterableIterator<Uint8Array>;
      } catch (error) {
        stream?.destroy();
        if (onAbort) op.signal.removeEventListener('abort', onAbort);
        op.dispose();
        throw storageError(error, op.signal);
      }
    },
    async remove(key, caller) {
      validateKey(key);
      const op = operation(caller);
      try {
        await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }), { abortSignal: op.signal });
      } catch (error) {
        throw storageError(error, op.signal);
      } finally { op.dispose(); }
    },
    close() {
      closed = true;
      for (const controller of pending) controller.abort();
      pending.clear();
      client.destroy();
    },
  };
}

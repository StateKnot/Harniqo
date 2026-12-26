import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, writeFile, readFile, stat, rm, symlink, open, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FrozenFileStore, maxFileBytes, saveVerifiedDownload, safeFilename, suggestedDownload } from '../src/main/files';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

test('native-selected bytes are frozen privately and opaque handles cannot cross scope', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harniqo-file-test-'));
  const files = new FrozenFileStore();
  try {
    const source = path.join(root, 'notes.txt');
    await writeFile(source, 'original input');
    const [selection] = await files.add([source], 'project-a', new AbortController().signal);
    assert.deepEqual(Object.keys(selection!).sort(), ['handle', 'name', 'sizeBytes']);
    const frozen = files.get(selection!.handle, 'project-a');
    await writeFile(source, 'changed after selection');
    assert.equal(await readFile(frozen.path, 'utf8'), 'original input');
    assert.equal(frozen.sha256, hash('original input'));
    if (process.platform !== 'win32') {
      assert.equal((await stat(frozen.path)).mode & 0o777, 0o600);
      assert.equal((await stat(path.dirname(frozen.path))).mode & 0o777, 0o700);
    }
    assert.throws(() => files.get(selection!.handle, 'project-b'), /file_selection_changed/);
    files.remove(selection!.handle);
    await assert.rejects(stat(frozen.path), { code: 'ENOENT' });
    files.close();
    await assert.rejects(stat(path.dirname(frozen.path)), { code: 'ENOENT' });
  } finally { files.close(); await rm(root, { recursive: true, force: true }); }
});

test('selection rejects symlinks, directories, unsafe names and oversize before preserving any new file', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harniqo-file-test-'));
  const files = new FrozenFileStore();
  try {
    const good = path.join(root, 'good.txt');
    const link = path.join(root, 'link.txt');
    await writeFile(good, 'okay');
    await symlink(good, link);
    for (const bad of [link, root]) {
      await assert.rejects(files.add([good, bad], 'scope', new AbortController().signal), /file_type_rejected/);
      assert.equal(files.list().length, 0);
    }
    const huge = path.join(root, 'huge.bin');
    const descriptor = await open(huge, 'w');
    await descriptor.truncate(maxFileBytes + 1); await descriptor.close();
    await assert.rejects(files.add([huge], 'scope', new AbortController().signal), /file_limit_exceeded/);
    await assert.rejects(files.add(Array(17).fill(good) as string[], 'scope', new AbortController().signal), /file_limit_exceeded/);
    for (const name of ['../x', 'CON.txt', 'x:y', 'x\\y', 'bad\u202Etxt', 'end.', 'end ']) assert.equal(safeFilename(name), false);
  } finally { files.close(); await rm(root, { recursive: true, force: true }); }
});

test('cancelled selection preserves no files', async () => {
  const files = new FrozenFileStore();
  const controller = new AbortController(); controller.abort();
  await assert.rejects(files.add(['/not-read'], 'scope', controller.signal), /file_read_failed/);
  assert.deepEqual(files.list(), []);
  files.close();
});

test('the native save suggestion cannot silently select a launcher or shell profile', () => {
  for (const name of ['document.pdf.lnk', 'index.HTML', '.bashrc', 'desktop.ini', 'setup.command', 'run.sh', 'show.desktop']) {
    assert.equal(suggestedDownload(name),'download.bin');
  }
  assert.equal(suggestedDownload('对比结果.xlsx'),'对比结果.xlsx');
});

test('artifact save verifies content before replacing the selected destination and cleans failed bytes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harniqo-file-test-'));
  const destination = path.join(root, 'output.html');
  const signal = new AbortController().signal;
  try {
    await writeFile(destination, 'existing');
    await assert.rejects(saveVerifiedDownload(destination, { sha256: hash('expected'), sizeBytes: 8 },
      async () => new Response('tampered'), signal), /download_integrity_failed/);
    assert.equal(await readFile(destination, 'utf8'), 'existing');
    assert.deepEqual(await readdir(root), ['output.html']);
    const text = '<script>never auto-open</script>';
    await saveVerifiedDownload(destination, { sha256: hash(text), sizeBytes: Buffer.byteLength(text) },
      async () => new Response(text), signal);
    assert.equal(await readFile(destination, 'utf8'), text);
    await assert.rejects(saveVerifiedDownload(destination, { sha256: hash('okay'), sizeBytes: 4 }, async () => {
      await writeFile(destination, 'changed during save');
      return new Response('okay');
    }, signal), /file_changed/);
    assert.equal(await readFile(destination, 'utf8'), 'changed during save');
    assert.deepEqual(await readdir(root), ['output.html']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('changes made while the file is being frozen invalidate the selection', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harniqo-file-test-'));
  const source = path.join(root, 'changing.bin');
  const files = new FrozenFileStore();
  let writing = true;
  try {
    await writeFile(source, Buffer.alloc(4 * 1024 * 1024));
    const mutator = await open(source, 'r+');
    const modifying = (async () => {
      let n = 0;
      while (writing) { await mutator.write(Buffer.from([++n % 256]), 0, 1, 0); }
    })();
    try { await assert.rejects(files.add([source], 'scope', new AbortController().signal), /file_changed/); }
    finally { writing = false; await modifying; await mutator.close(); }
    assert.deepEqual(files.list(), []);
  } finally { files.close(); await rm(root, { recursive: true, force: true }); }
});

test('cancellation of a stalled body closes the reader without publishing or retrying', { timeout: 5000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harniqo-file-test-'));
  const destination = path.join(root, 'result.bin');
  const controller = new AbortController();
  const file = { sha256: hash('ab'), sizeBytes: 2 };
  let requests = 0, pulls = 0, cancelled = false;
  try {
    await writeFile(destination, 'previous');
    await assert.rejects(saveVerifiedDownload(destination, file, async () => {
      requests++;
      return new Response(new ReadableStream({
        pull(stream) {
          if (++pulls === 1) stream.enqueue(Buffer.from('a'));
          else setImmediate(() => controller.abort());
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), { headers: {
        'accept-ranges': 'bytes', 'content-length': '2', etag: '"' + file.sha256 + '"',
      } });
    }, controller.signal), { name: 'AbortError' });
    assert.equal(requests, 1);
    assert.equal(cancelled, true);
    assert.equal(await readFile(destination, 'utf8'), 'previous');
    assert.deepEqual(await readdir(root), ['result.bin']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a 64 MiB download recovers at an unaligned offset and verifies the published bytes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'harniqo-file-test-'));
  const destination = path.join(root, 'large.bin');
  const size = 64 * 1024 * 1024, split = 31 * 1024 * 1024 + 17;
  const chunk = Buffer.alloc(64 * 1024);
  const expected = createHash('sha256');
  for (let i = 0; i < size / chunk.length; i++) expected.update(chunk.fill(i % 251));
  const sha256 = expected.digest('hex');
  const requests: number[] = [];
  try {
    await saveVerifiedDownload(destination, { sha256, sizeBytes: size }, async offset => {
      requests.push(offset);
      const headers = new Headers({ etag: '"' + sha256 + '"', 'accept-ranges': 'bytes',
        'content-length': String(size - offset) });
      if (offset) headers.set('content-range', 'bytes ' + offset + '-' + (size - 1) + '/' + size);
      const end = offset ? size : split;
      let position = offset;
      return new Response(new ReadableStream({
        pull(stream) {
          if (position === end) return stream.close();
          const length = Math.min(end - position, chunk.length - position % chunk.length);
          stream.enqueue(Buffer.alloc(length, Math.floor(position / chunk.length) % 251));
          position += length;
        },
      }), { status: offset ? 206 : 200, headers });
    }, new AbortController().signal);
    assert.deepEqual(requests, [0, split]);
    const actual = createHash('sha256');
    for await (const bytes of createReadStream(destination)) actual.update(bytes);
    assert.equal(actual.digest('hex'), sha256);
    assert.deepEqual(await readdir(root), ['large.bin']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

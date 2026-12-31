import { constants } from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export async function privateFile(path, maximum, secret=true) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw Error('invalid_private_file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || (secret && (st.uid !== process.getuid() || st.nlink !== 1)) || (st.mode & (secret ? 0o077 : 0o022)) || st.size > maximum || !st.size)
      throw Error('invalid_private_file');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

// SQLite primary error 13 is SQLITE_FULL. Keep unrelated I/O failures distinct.
export function storageFull(error) {
  return error?.message==='supervisor_storage_full' || ['ENOSPC','EDQUOT'].includes(error?.code)
    || (error?.code==='ERR_SQLITE_ERROR' && (error.errcode & 255)===13);
}

export async function openState(directory, deploymentIdentity, existingOnly=false) {
  if (!isAbsolute(directory) || await realpath(directory) !== directory) throw Error('invalid_state_directory');
  const st = await lstat(directory);
  if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077) throw Error('invalid_state_directory');
  const path = join(directory, 'supervisor.sqlite');
  const fd = await open(path, constants.O_RDWR | (existingOnly ? 0 : constants.O_CREAT) | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077) throw Error('invalid_state_file');
  } finally { await fd.close(); }
  // Keep the exclusive connection lock for the whole lifetime of this supervisor.
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0;
      BEGIN EXCLUSIVE;`);
    if (!existingOnly) db.exec(`CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS assigned (id TEXT PRIMARY KEY, assignment TEXT NOT NULL, local TEXT NOT NULL) STRICT;`);
    db.exec('COMMIT');
    const get = db.prepare('SELECT value FROM state WHERE k=?');
    const set = db.prepare('INSERT INTO state VALUES(?,?) ON CONFLICT(k) DO UPDATE SET value=excluded.value');
    const value = key => {
      const row = get.get(key);
      return row ? JSON.parse(row.value) : null;
    };
    const failure = new AbortController();
    const write = operation => {
      failure.signal.throwIfAborted();
      try { return operation(); }
      catch (error) {
        if (!storageFull(error)) throw error;
        failure.abort(Error('supervisor_storage_full'));
        throw failure.signal.reason;
      }
    };
    const save = (key, item) => write(()=>set.run(key, JSON.stringify(item)));
    const existing = value('deployment');
    if ((existingOnly || existing !== null) && existing !== deploymentIdentity) throw Error('supervisor_scope_changed');
    if (existing === null) save('deployment', deploymentIdentity);
    const tx = callback => write(()=>{
      db.exec('BEGIN IMMEDIATE');
      try { callback(); db.exec('COMMIT'); }
      catch (error) {
        // SQLITE_FULL can roll back the transaction before returning the error.
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    });
    return {
      directory, value, save, tx, storageFailure:failure.signal, close: () => db.close(),
      assignments: () => db.prepare('SELECT assignment,local FROM assigned ORDER BY id').all()
        .map(row => ({ assignment: JSON.parse(row.assignment), local: JSON.parse(row.local) })),
      accept(assignment, local={}) {
        tx(() => {
          const prior = db.prepare('SELECT assignment FROM assigned WHERE id=?').get(assignment.id);
          if (prior) throw Error('unexpected_duplicate_assignment');
          db.prepare('INSERT INTO assigned VALUES(?,?,?)').run(assignment.id,JSON.stringify(assignment),
            JSON.stringify({...local,claimRequestId:value('claim')?.request_id}));
          save('claim',null);
        });
      },
      update(assignment, local) {
        const {changes} = write(()=>db.prepare('UPDATE assigned SET assignment=?,local=? WHERE id=?')
          .run(JSON.stringify(assignment),JSON.stringify(local),assignment.id));
        if (changes !== 1) throw Error('missing_durable_assignment');
      },
      release(id) { write(()=>db.prepare('DELETE FROM assigned WHERE id=?').run(id)); },
    };
  } catch (error) { db.close(); throw error; }
}

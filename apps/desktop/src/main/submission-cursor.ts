import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkbenchError } from './run-stream';

export type CursorOwner = { dir:string; origin:string; issuer:string; clientId:string; subject:string };
type Target = {id:string; organization_id:string; project_id:string; session_id:string; deployment_revision_id:string};
type Cursor = { key:string; ticket:string; session:string; revision:string };
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

// The idempotency key is a lookup cursor, never an access grant. Persist only
// UUIDs. The renderer gets a separate ticket, never the original command key.
export function submissionCursor(owner:CursorOwner,api:string,site:string,target:Target) {
  const binding=createHash('sha256').update(JSON.stringify([owner.origin,api,owner.issuer,owner.clientId,
    owner.subject,site,target.organization_id,target.project_id,target.id])).digest('hex');
  return boundCursor(owner.dir,binding,target.session_id,target.deployment_revision_id);
}

export function comparisonRerunCursor(owner:CursorOwner,api:string,site:string,source:{
  id:string;plan:{organization_id:string;project_id:string;platform_epoch:string;snapshot_sha256:string};
}) {
  const {id,plan}=source;
  const binding=createHash('sha256').update(JSON.stringify(['comparison-rerun',owner.origin,api,owner.issuer,
    owner.clientId,owner.subject,site,plan.organization_id,plan.project_id,id,plan.snapshot_sha256])).digest('hex');
  return boundCursor(owner.dir,binding,id,plan.platform_epoch);
}

function boundCursor(dir:string,binding:string,session:string,revision:string) {
  const file=join(dir,'submission-'+binding+'.json');
  const unavailable=()=>new WorkbenchError('submission_storage_unavailable');
  function read():Cursor|undefined {
    let fd:number|undefined;
    try {
      fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const stat=fstatSync(fd);
      if (!stat.isFile() || stat.size>512 || (process.platform!=='win32' &&
        (stat.uid!==process.getuid?.() || stat.mode & 0o077))) throw unavailable();
      const data=JSON.parse(readFileSync(fd,'utf8'));
      if (data.binding!==binding || ![data.key,data.ticket,data.session,data.revision]
        .every(v=>typeof v==='string' && uuid.test(v))) throw unavailable();
      return {key:data.key,ticket:data.ticket,session:data.session,revision:data.revision};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code==='ENOENT') return;
      throw unavailable();
    } finally {
      if (fd!==undefined) closeSync(fd);
    }
  }

  function reserve(key:string) {
    if (!uuid.test(key)) throw new WorkbenchError('invalid_workbench_input');
    const cursor={binding,key,ticket:randomUUID(),session,revision};
    const tmp=file+'.'+cursor.ticket;
    try {
      writeFileSync(tmp,JSON.stringify(cursor),{flag:'wx',mode:0o600,flush:true});
      // Publish the complete file exclusively. A concurrent start cannot overwrite an unknown outcome.
      linkSync(tmp,file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code==='EEXIST') throw new WorkbenchError('submission_pending');
      throw unavailable();
    } finally {
      try { unlinkSync(tmp); } catch { /* A private orphan has no authority. */ }
    }
  }

  function release(key:string) {
    if (read()?.key!==key) return;
    try { unlinkSync(file); } catch { throw unavailable(); }
  }
  return {read,reserve,release};
}

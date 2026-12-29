import {randomUUID} from 'node:crypto';
import {mkdtemp,realpath,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {readLocalReport} from '@harniqo/client/experiment-reader';
import type {VerificationArchive} from '@harniqo/client/runtime';
import {FileInputError,safeFilename} from './files';
import {WorkbenchError} from './run-stream';

// Use the same files as individual exports. No path is accepted from the
// renderer or the archive. Publish the whole set with one directory rename.
export async function saveAuditFolder(destination:string,id:string,report:Buffer,
  archives:ReadonlyMap<string,VerificationArchive>,signal:AbortSignal,reauthorize:()=>Promise<void>) {
  if(!path.isAbsolute(destination)) throw new FileInputError('invalid_file_name');
  let staged:string|undefined;
  try {
    const parent=await realpath(destination);
    const name='harniqo-'+randomUUID();
    const directory=await mkdtemp(path.join(parent,'.harniqo-audit-'));
    staged=directory;
    const files:string[]=[];
    const add=async(filename:string,bytes:string|Buffer)=>{
      signal.throwIfAborted();
      if(!safeFilename(filename)) throw new FileInputError('invalid_file_name');
      const target=path.join(directory,filename);
      await writeFile(target,bytes,{mode:0o600,flag:'wx',flush:true,signal});
      files.push(target);
    };
    await add('harniqo-audit-'+id+'.json',report);
    for(const [key,archive] of archives) await add('harniqo-verification-'+key+'.json',archive.document);
    // Validate the files with the offline reader, including the binding of
    // each grade to its trial, final attempt, stop receipt and ledger entry.
    const saved=await readLocalReport(files).catch(()=>{throw new FileInputError('download_integrity_failed');});
    let matched=0;
    for(const row of saved.rows) {
      if(!!row.grade!==!!row.evidence||!!row.judge!==!!row.judgeEvidence)
        throw new FileInputError('download_integrity_failed');
      for(const proof of [row.evidence,row.judgeEvidence]) {
        if(!proof) continue;
        if(proof.sha256!==archives.get(proof.verification.id)?.sha256) throw new FileInputError('download_integrity_failed');
        matched++;
      }
    }
    if(!saved.hasLedger||!matched||matched!==archives.size) throw new FileInputError('download_integrity_failed');
    signal.throwIfAborted();
    await reauthorize();
    if(await realpath(destination)!==parent) throw new FileInputError('file_changed');
    signal.throwIfAborted();
    await rename(staged,path.join(parent,name));
    staged=undefined;
    return name;
  } catch(error) {
    if(error instanceof FileInputError||error instanceof WorkbenchError) throw error;
    throw new FileInputError('folder_save_failed');
  } finally {
    if(staged) await rm(staged,{recursive:true,force:true});
  }
}

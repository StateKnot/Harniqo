import {createHash} from 'node:crypto';
import {sql,type Kysely} from 'kysely';
import {verificationDocument,type VerificationArchive} from '@harniqo/client/runtime';
import {checkMembership,inScope,RunStoreError,type ProjectPrincipal} from './index.ts';

export function verificationArchive(db:Kysely<unknown>,scope:ProjectPrincipal,id:string,verification:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const archive=(await sql<VerificationArchive>`SELECT document,sha256 FROM harniqo.verification_archives
      WHERE (organization_id,project_id,experiment_id,verification_attempt_id)=
        (${scope.organizationId},${scope.projectId},${id},${verification})`.execute(tx)).rows[0];
    if(!archive) throw new RunStoreError('NOT_FOUND');
    const record=verificationDocument(archive.document);
    if(!record || record.organization_id!==scope.organizationId || record.project_id!==scope.projectId ||
      record.experiment_id!==id || record.verification.id!==verification ||
      createHash('sha256').update(archive.document).digest('hex')!==archive.sha256)
      throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
    return archive;
  });
}

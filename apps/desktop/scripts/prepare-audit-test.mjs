// Use the desktop's compiled folder writer and public synthetic data only.
// Nothing here launches a Trial, assigns a real score or accesses a platform.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {mkdtemp,readdir,readFile} from 'node:fs/promises';
import {generate,matrix,receipt} from '../../../scripts/qualification/evaluation/scale-fixtures.mjs';
import {saveAuditFolder} from '../.test-build/src/main/audit-folder.js';

const parent=await mkdtemp(join(process.argv[2],'synthetic-'));
const source=await generate(parent,'report.json',matrix('baseline'));
const id=source.manifest.draft.experiment_id;
const report=await readFile(join(parent,'report.json'));
const archives=new Map();
for(let i=0;i<180;i++) {
  const proof=receipt(source,i);
  if(i===179) proof.output_sha256='f'.repeat(64);
  // Keep whitespace to detect a reserialized archive.
  const document=JSON.stringify(proof,null,2)+'\n';
  const sha256=createHash('sha256').update(document).digest('hex');
  archives.set(proof.verification.id,{document,sha256});
}
let checks=0;
const publish=()=>saveAuditFolder(parent,id,report,archives,new AbortController().signal,async()=>{checks++;});
const before=await readdir(parent);
const last=source.report.execution.at(-1).verification.id;
const entry=archives.get(last);
archives.delete(last);
await assert.rejects(publish(),/download_integrity_failed/);
archives.set(last,{...entry,sha256:'0'.repeat(64)});
await assert.rejects(publish(),/download_integrity_failed/);
assert.equal(checks,0);
assert.deepEqual(await readdir(parent),before);
archives.set(last,entry);
const folder=join(parent,await publish());
assert.equal(checks,1);
assert.equal((await readdir(folder)).length,181);
assert.equal(await readFile(join(folder,'harniqo-verification-'+last+'.json'),'utf8'),entry.document);
console.log(folder);

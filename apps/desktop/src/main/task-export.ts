import {createHash} from 'node:crypto';
import {taskTarHeader,validTaskExportReceipt,type DispositionImpact,type TaskExportReceipt} from '@harniqo/client/runtime';
import {FileInputError,publishDownload} from './files';

const invalid=()=>new FileInputError('download_integrity_failed');

// Read regular USTAR members without extracting them. Only one incomplete
// block is buffered, even when the archive contains many large attachments.
export async function saveTaskArchive(destination:string,impact:DispositionImpact,download:()=>Promise<Response>,
  signal:AbortSignal,recheck:()=>Promise<void>) {
  if(!destination.toLowerCase().endsWith('.tar')) throw new FileInputError('invalid_file_name');
  return publishDownload(destination,signal,async consume=>{
    const response=await download();
    if(response.headers.get('content-type')?.split(';')[0]!=='application/x-tar'||!response.body) {
      await response.body?.cancel();
      throw invalid();
    }
    const hash=createHash('sha256');
    const whole=createHash('sha256');
    const paths=new Set<string>();
    const block=Buffer.alloc(512);
    let offset=0,remaining=0,ending=0,records=0,inputs=0,artifacts=0,reports=0;
    let readingReceipt=false;
    let receipt:TaskExportReceipt|undefined;
    function accept() {
      if(receipt) {
        if(++ending>2||block.some(n=>n!==0)) throw invalid();
      } else if(remaining) {
        if(remaining<512&&block.subarray(remaining).some(n=>n!==0)) throw invalid();
        if(readingReceipt) {
          const value:unknown=JSON.parse(block.toString('utf8',0,remaining));
          if(!validTaskExportReceipt(value)||value.sha256!==hash.digest('hex')||
            value.entries!==paths.size||value.runs!==impact.runs||value.pruned_runs>value.runs||
            value.scope!==impact.scope||value.confirmation!==impact.confirmation||
            value.session_id!==impact.session_id||value.run_id!==impact.run_id||
            records!==impact.runs||!paths.has('runs/'+impact.run_id+'/record.json')||
            inputs!==impact.categories.inputs.total||artifacts!==impact.categories.artifacts.total||
            reports!==impact.categories.reports.total) throw invalid();
          receipt=value;
        } else hash.update(block);
        remaining=Math.max(0,remaining-512);
      } else {
        const name=block.toString('ascii',0,block.indexOf(0));
        const size=parseInt(block.toString('ascii',124,135),8);
        if(!block.equals(taskTarHeader(name,size))||paths.has(name)||(!paths.size&&name!=='manifest.json')) throw invalid();
        remaining=size;
        if(name==='receipt.json') {
          if(!size||size>512) throw invalid();
          readingReceipt=true;
        } else {
          paths.add(name);
          if(name.endsWith('/record.json')) records++;
          if(name.startsWith('inputs/')) inputs++;
          if(name.startsWith('artifacts/')) artifacts++;
          if(name.startsWith('reports/')) reports++;
          hash.update(block);
        }
      }
    }
    const reader=response.body.getReader();
    try {
      for(;;) {
        signal.throwIfAborted();
        const {value,done}=await reader.read();
        if(done) break;
        whole.update(value);
        for(let i=0;i<value.length;) {
          const n=Math.min(512-offset,value.length-i);
          block.set(value.subarray(i,i+n),offset);
          offset+=n;
          i+=n;
          if(offset===512) {
            try {accept();} catch {throw invalid();}
            offset=0;
          }
        }
        await consume(value);
      }
    } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
    if(offset||ending!==2||!receipt) throw invalid();
    return {sha256:whole.digest('hex'),prunedRuns:(receipt as TaskExportReceipt).pruned_runs};
  },recheck);
}

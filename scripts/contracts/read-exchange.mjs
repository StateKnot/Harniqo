import {pathToFileURL} from 'node:url';
import {read,inspect} from '../../packages/client/experiment-reader.mjs';
export {read,inspect};

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) try {
  if(process.argv.length!==3&&process.argv.length!==4) throw Error();
  console.log(JSON.stringify(inspect(await read(process.argv[2]),process.argv[3]===undefined?undefined:await read(process.argv[3]))));
} catch {
  console.error('Cannot read or reconcile the supplied files. Usage: node scripts/contracts/read-exchange.mjs REPORT.json [TRACE.json]');
  process.exitCode=1;
}

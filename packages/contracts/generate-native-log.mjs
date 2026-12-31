// The workspace guest ships source without node_modules. Compile the same
// draft 2020-12 log boundary once, including its Unicode length check.
import { Ajv2020 } from 'ajv/dist/2020.js';
import standalone from 'ajv/dist/standalone/index.js';
import { readFile, writeFile } from 'node:fs/promises';
import schema from './schemas/contract.schema.json' with {type:'json'};

const compiler=new Ajv2020({code:{source:true,esm:true,lines:true},messages:false});
const validate=compiler.compile(schema.$defs.HermesLogRecord);
const code=standalone(compiler,validate)
  .replace('require("ajv/dist/runtime/ucs2length").default','value => { let count=0; for (const _ of value) count++; return count; }');
if (/\brequire\s*\(|\bimport\s/u.test(code)) throw Error('Unexpected standalone validator dependency');
const output='// Generated from HermesLogRecord by node packages/contracts/generate-native-log.mjs\n'+code.trimEnd()+'\n';
const path=new URL('native-log.generated.mjs',import.meta.url);
if (process.argv[2]==='--check') {
  if (await readFile(path,'utf8')!==output) throw Error('Regenerate the guest log validator');
} else await writeFile(path,output);

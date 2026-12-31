// Letta Code local backend. The operator supplies an isolated HOME and cwd.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

if (process.argv[2]==='--check') {
  const {requireProgram}=await import('../cli-provider.mjs');
  requireProgram('letta');
  process.exit(0);
}

const {OPENAI_API_KEY:key,OPENAI_BASE_URL:base,OPENAI_MODEL_NAME:model}=process.env;
const prompt=readFileSync(0,'utf8');
if (!key || !base || !model || !prompt.trim()) throw Error('invalid_provider_configuration');
const result=execFileSync('letta',[
  '--backend','local','--no-mods','--new-agent','--toolset','none',
  '--model','openai-compatible/'+model,'-p',prompt,
],{encoding:'utf8',timeout:90000,killSignal:'SIGKILL',maxBuffer:65536,
  env:{...process.env,OPENAI_COMPATIBLE_BASE_URL:base,OPENAI_COMPATIBLE_API_KEY:key}});
if (!result.trim() || result.includes(key)) throw Error('invalid_provider_reply');
process.stdout.write(result);

import {readFileSync} from 'node:fs';
import {Agent} from '@mastra/core/agent';
import {createOpenAICompatible} from '@ai-sdk/openai-compatible';

if (process.argv[2]==='--check') process.exit(0);

const {OPENAI_API_KEY:apiKey,OPENAI_BASE_URL:baseURL,OPENAI_MODEL_NAME:model}=process.env;
const prompt=readFileSync(0,'utf8');
if (!apiKey || !baseURL || !model || !prompt.trim()) throw Error('invalid_provider_configuration');
const client=createOpenAICompatible({name:'provider',apiKey,baseURL});
const agent=new Agent({id:'agent',name:'Assistant',instructions:'Reply precisely to the user.',model:client(model)});
const {text}=await agent.generate(prompt);
if (!text?.trim() || text.includes(apiKey)) throw Error('invalid_provider_reply');
process.stdout.write(text);

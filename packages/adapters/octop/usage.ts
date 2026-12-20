import { createHash } from 'node:crypto';
import type { HermesTokens } from '../hermes/adapter.ts';

type Json=Record<string,unknown>;
type Counts=Required<HermesTokens>;
const object=(v:unknown):v is Json=>!!v && typeof v==='object' && !Array.isArray(v);
const count=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0;
export function messageKey(id:unknown) {
  return typeof id==='string' && id.trim() && id.length<=512
    ? createHash('sha256').update(id).digest('hex') : '';
}

function read(value:unknown):Counts|undefined {
  if (!object(value)) return;
  const input=value.input_tokens??value.prompt_tokens,output=value.output_tokens??value.completion_tokens;
  if (!count(input) || !count(output) || !input || !output) return;
  const total=input+output;
  if (!count(total) || (value.total_tokens!==undefined && value.total_tokens!==total)) return;
  return {input,output,total};
}

// Each LangGraph call can appear on both streams and in multiple snapshots.
// Only receipts matching this turn's final REST assistant messages are billable.
export class OctopMeter {
  readonly #samples=new Map<string,Counts|null>();
  #ambiguous=false;
  constructor(saved?:string|null) {
    if (saved) {
      const state=JSON.parse(saved);
      this.#ambiguous=state.ambiguous;
      for (const [key,value] of state.samples) this.#samples.set(key,value);
    }
  }
  save() {
    return JSON.stringify({ambiguous:this.#ambiguous,samples:[...this.#samples]});
  }
  #observe(id:unknown,model:unknown,usage:unknown,expected:string) {
    const key=messageKey(id);
    if (!key || this.#samples.size>=512 && !this.#samples.has(key)) {
      this.#ambiguous=true;
      return;
    }
    const sample=read(usage);
    const prior=this.#samples.get(key);
    if (!sample || (model && model!==expected) || prior===null ||
      (prior && (prior.input!==sample.input || prior.output!==sample.output))) {
      this.#samples.set(key,null);
    } else this.#samples.set(key,sample);
  }
  observe(frame:Json,expected:string) {
    if (frame.type==='usage') {
      this.#observe(frame.call_id,frame.model,frame.usage,expected);
      return;
    }
    if (frame.type!=='state_update' && frame.type!=='state_snapshot') return;
    const messages=object(frame.data)?frame.data.messages:frame.data;
    if (!Array.isArray(messages)) return;
    const last=messages.findLastIndex(m=>object(m) && ['human','user'].includes(String(m.role??m.type)));
    for (const m of messages.slice(last+1)) {
      if (!object(m) || !['ai','assistant'].includes(String(m.role??m.type))) continue;
      const meta=object(m.response_metadata)?m.response_metadata:{};
      const usage=m.usage_metadata??meta.token_usage??meta.usage;
      if (usage) this.#observe(m.id,meta.model_name??meta.model,usage,expected);
    }
  }
  result(keys:string[]) {
    if (this.#ambiguous || !keys.length || this.#samples.size!==keys.length || new Set(keys).size!==keys.length) return {};
    let input=0,output=0;
    for (const key of keys) {
      const sample=this.#samples.get(key);
      if (!sample) return {};
      input+=sample.input;
      output+=sample.output;
    }
    const total=input+output;
    return count(total)?{tokens:{input,output,total}}:{};
  }
}

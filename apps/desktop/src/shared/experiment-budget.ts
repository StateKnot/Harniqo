import type {ExperimentManifest} from '@harniqo/client/runtime';

// Budget amounts have at most twelve fractional digits. Never round a small
// deficit away, even when the whole amount exceeds Number.MAX_SAFE_INTEGER.
function units(amount:string) {
  const [whole,fraction='']=amount.split('.');
  return BigInt(whole+fraction.padEnd(12,'0'));
}

type Gap={blocker:'quota'|'max_runs'|'concurrency'|'spend';scope:'project'|'organization'|'runs'|'parallel'|'balance'|'cap';shortBy:string};

export function experimentBudgetGaps({eligible,draft,budget}:ExperimentManifest) {
  const gaps:Gap[]=[];
  const count=(scope:Gap['scope'],blocker:Gap['blocker'],delta:number)=>{
    if(delta>0) gaps.push({scope,blocker,shortBy:String(delta)});
  };
  count('project','quota',eligible-budget.project_remaining);
  count('organization','quota',eligible-budget.organization_remaining);
  count('runs','max_runs',eligible-draft.max_runs);
  count('parallel','concurrency',draft.concurrency-budget.concurrent_limit);
  const spend=budget.spend;
  if(spend) {
    const compare=(scope:'balance'|'cap',limit:string)=>{
      const delta=units(spend.planned_hold)-units(limit);
      if(delta<=0n) return;
      const value=delta.toString().padStart(13,'0');
      const fraction=value.slice(-12).replace(/0+$/,'');
      gaps.push({scope,blocker:'spend',shortBy:value.slice(0,-12)+(fraction?'.'+fraction:'')+' '+spend.currency});
    };
    compare('balance',spend.remaining);
    if(draft.max_spend!==null) compare('cap',draft.max_spend);
  }
  return gaps;
}

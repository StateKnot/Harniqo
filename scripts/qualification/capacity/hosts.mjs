import assert from 'node:assert/strict';
import { steady, uuid } from './sample.mjs';

// The reporter consumes one ordered counter log per dedicated execution host.
// Keep the private UUIDs for independent reconciliation, never in the summary.
export function hostReport(hosts,start) {
  assert.ok(hosts.length>0);
  const end=start+steady;
  const min={cpu:1,memory:1,disk:1};
  const series=hosts.map(({offsetMs,rows})=>{
    assert.ok(Number.isFinite(offsetMs) && rows.length>1);
    const points=[];
    let previous=-Infinity;
    for(const row of rows) {
      const at=row.at-offsetMs;
      assert.ok(Number.isFinite(at) && at>previous);
      previous=at;
      if(at<start-2000 || at>end+2000) continue;
      if(points.length) assert.ok(at-points.at(-1).at<=2000,'host sample gap');
      const values={cpu:row.idle,memory:row.available/row.memory,disk:row.free/row.disk};
      assert.ok(row.memory>0 && row.disk>0 && Array.isArray(row.domains));
      for(const [key,value] of Object.entries(values)) {
        assert.ok(Number.isFinite(value) && value>=0 && value<=1);
        if(at>=start && at<=end) min[key]=Math.min(min[key],value);
      }
      for(const id of row.domains) assert.match(id,uuid);
      points.push({at,domains:row.domains});
    }
    assert.ok(points[0]?.at<=start && points.at(-1)?.at>=end,'host coverage');
    return {points,index:0};
  });
  let low=Infinity,high=0;
  // Compare each change in observed occupancy, not only a high-water mark.
  const observed = new Set([start,...series.flatMap(s=>s.points.map(p=>p.at).filter(t=>t>=start && t<=end))]);
  for(const at of [...observed].sort((a,b)=>a-b)) {
    const domains=[];
    for(const s of series) {
      while(s.points[s.index+1]?.at<=at) s.index++;
      domains.push(...s.points[s.index].domains);
    }
    assert.equal(domains.length,new Set(domains).size,'duplicate active domain');
    low=Math.min(low,domains.length);
    high=Math.max(high,domains.length);
  }
  return {hosts:hosts.length,minFreeFraction:min,minActive:low,maxActive:high,
    withinTarget:low===8 && high===8 && Object.values(min).every(value=>value>=.25)};
}

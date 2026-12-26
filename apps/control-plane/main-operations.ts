import { randomUUID } from 'node:crypto';
import { lstat, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { guardConnection } from './release-schema.ts';
import { databaseConnectionString } from './workbench-runtime.ts';
import { loadS3ObjectStore } from './workbench-assets/object-store.ts';
import { operate } from './workbench-assets/operations.ts';

// Fixed allowlist. Never spread raw query rows, identifiers, or exception text into reports.
const gauges = {
  queued:'待执行任务',queue_seconds:'最长等待（秒）',capacity_wait:'批测等待容量',online_capacity:'在线注册容量',
  writers:'未释放写入者',retries:'重试执行中',reconciling:'执行待核对',unmatched_writers:'写入者与任务不符',
  direct_binding_unavailable:'直连执行未确认就绪',lost_assignments:'失联或过期分配',vm_open:'未收到停止证明的 VM',vm_stop_pending:'等待 VM 停止证明',
  grading_stop_pending:'评分 VM 停止待确认',model_pending:'模型回执超时',released_after_attempt:'有执行记录却已释放金额',
  reserved:'未结算运行预留',billing_pending:'运行待账单',grading_pending:'评分待账单',
  checked:'本轮检查文件',missing:'文件缺失',corrupt:'文件内容不符',unavailable:'读取未确认',overdue:'文件巡检逾期',
  candidates:'本轮回收候选',expired:'本轮过期上传',deleted:'本轮删除确认',failed_deletes:'本轮删除失败',
  history_enabled:'启用历史自动清理',history_candidates:'本轮可清理的历史',history_deleted:'本轮已清理的历史',
  reports_enabled:'启用报告自动清理',reports_candidates:'本轮可清理的报告',reports_deleted:'本轮已清理的报告',
  audit_enabled:'启用审计自动清理',audit_candidates:'本轮可清理的审计记录',audit_deleted:'本轮已清理的审计记录',
  file_retention_enabled:'启用到期文件清理',file_candidates:'本轮可清理的文件',file_detached:'本轮已提交回收的文件',
  trace_enabled:'启用轨迹自动清理',trace_candidates:'本轮可清理轨迹的任务',trace_deleted:'本轮已清理轨迹的任务',
  deletion_pending:'删除待确认',backlog:'回收可能有积压',apply:'启用自动回收',
};
type Key=keyof typeof gauges;
const limits:Partial<Record<Key,number>>={
  queue_seconds:300,capacity_wait:1,reconciling:1,unmatched_writers:1,direct_binding_unavailable:1,lost_assignments:1,vm_stop_pending:1,
  grading_stop_pending:1,model_pending:1,released_after_attempt:1,
  missing:1,corrupt:1,unavailable:1,overdue:1,failed_deletes:1,deletion_pending:1,backlog:1,
};

async function checkOutput(directory:string) {
  const info=await lstat(directory);
  if (!isAbsolute(directory) || !info.isDirectory() || info.uid!==process.getuid?.() || info.mode & 0o027)
    throw Error('unsafe_operations_directory');
}

export async function publish(directory:string,values:Record<string,number>) {
  await checkOutput(directory);
  const now=new Date(),alerts:Key[]=[],cards:string[]=[],metrics:string[]=[];
  for (const key of Object.keys(gauges) as Key[]) {
    const value=values[key];
    if (value===undefined || !Number.isSafeInteger(value) || value<0) throw Error('invalid_operations_counter');
    const warn=value>=(limits[key]??Infinity);
    if (warn) alerts.push(key);
    cards.push(`<div class="${warn?'warn':''}"><dt>${gauges[key]}</dt><dd>${value}</dd></div>`);
    metrics.push(`harniqo_ops_${key} ${value}`);
  }
  metrics.push(`harniqo_ops_last_success_seconds ${Math.floor(now.getTime()/1000)}`);
  const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>Harniqo · 执行运维</title><style>body{font:16px system-ui;color:#183731;background:#f4f7f6;max-width:1080px;margin:3rem auto;padding:0 1rem}
    dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:.7rem}div{background:white;padding:1rem;border-radius:.6rem}
    dd{font-size:1.8rem;margin:.3rem 0 0}.warn{color:#9e320c;background:#fff1dc}small{color:#47605c}</style>
    <h1>Harniqo · 执行运维</h1><p>${now.toISOString()} · ${values.apply?'自动回收':'仅巡检'} · 超过五分钟请检查定时任务</p>
    <p>${alerts.length?'需关注 '+alerts.map(k=>gauges[k]).join('、'):'本轮无阈值告警'}</p>
    <dl>${cards.join('')}</dl><small>失联任务须核对执行回执、停止证明和在途费用。文件读取失败时保留上次确认的异常。</small></html>`;
  async function save(name:string,content:string) {
    const tmp=join(directory,'.'+randomUUID());
    await writeFile(tmp,content,{flag:'wx',mode:0o640});
    await rename(tmp,join(directory,name));
  }
  await save('index.html',html);
  await save('harniqo.prom',metrics.join('\n')+'\n');
  return alerts;
}

if (import.meta.main) {
  process.umask(0o027);
  let db:Kysely<unknown>|undefined;
  let store:Awaited<ReturnType<typeof loadS3ObjectStore>>|undefined;
  try {
    const [database,assets,output,mode,...rest]=process.argv.slice(2);
    if (!database || !assets || !output || rest.length || !['inspect','apply'].includes(mode??'')) throw Error('invalid_arguments');
    await checkOutput(output);
    const pool=new Pool({connectionString:await databaseConnectionString(database),onConnect:guardConnection,
      max:1,connectionTimeoutMillis:3000,statement_timeout:8000,lock_timeout:1000,idle_in_transaction_session_timeout:5000});
    pool.on('error',()=>{process.exitCode=1;});
    db=new Kysely({dialect:new PostgresDialect({pool})});
    store=await loadS3ObjectStore(assets);
    const alerts=await publish(output,await operate(db,store,mode==='apply',process.env.HARNIQO_TRACE_RETENTION==='apply',
      process.env.HARNIQO_FILE_RETENTION==='apply',{
        reports:process.env.HARNIQO_REPORT_RETENTION==='apply',
        history:process.env.HARNIQO_HISTORY_RETENTION==='apply',audit:process.env.HARNIQO_AUDIT_RETENTION==='apply',
      }));
    if (alerts.length) console.warn('Harniqo operations alerts',alerts.join(','));
  } catch {
    console.error('Harniqo operations failed. Check service credentials, database release, storage and output directory.');
    process.exitCode=1;
  } finally {
    store?.close();
    await db?.destroy();
  }
}

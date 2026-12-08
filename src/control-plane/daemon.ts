import { once } from 'node:events';
import { MessageChannel } from 'node:worker_threads';
import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { cliConfig, takeProxyToken, type Config } from './config.js';
import { openDb } from './db.js';
import { proxy } from '../cred-proxy/server.js';
import { patrol, patrolLoop } from '../prechecks/patrol-target.js';
import { runDueDream } from '../prechecks/nightly-dreaming.js';
import { createChannelRegistry } from '../channels/base.js';

const log=(event:string, fields:Record<string,unknown>={})=>
  console.log(JSON.stringify({time:new Date().toISOString(),event,...fields}));

async function waitForShutdown(signal: AbortSignal) {
  if (signal.aborted) return;
  // A referenced port keeps the event loop alive without a timer or polling.
  const {port1,port2} = new MessageChannel();
  port1.ref();
  try { await once(signal,'abort'); }
  finally { port1.close(); port2.close(); }
}

export async function serve(c:Config,token:string,signal:AbortSignal) {
  const db=openDb(c.state_db,false,false,c.patrol.target_name);
  const stop=new AbortController();
  const abort=()=>stop.abort();
  signal.addEventListener('abort',abort,{once:true});
  if(signal.aborted) abort();
  const pause=(ms:number)=>sleep(ms,undefined,{signal:stop.signal}).catch((e:Error)=>{
    if(e.name!=='AbortError') throw e;
  });
  async function outbox() {
    const active = c.outbox.active_channels;
    const channels = createChannelRegistry(c.root,active);
    while (!stop.signal.aborted) {
      try { channels.flush(db,Date.now,active); }
      catch { log('outbox.retry'); await pause(60000); continue; }
      await pause(1000);
    }
  }
  async function dreams() {
    while(!stop.signal.aborted) {
      try {
        const result=runDueDream(c,db);
        if(result.status) log('dreaming.'+result.status,{occurrence_id:result.occurrence,next_run_utc:new Date(result.next).toISOString()});
        await pause(Math.max(1,result.next-Date.now()));
      } catch { log('dreaming.retry'); await pause(60000); }
    }
  }
  async function patrols(local:Config) {
    while(!stop.signal.aborted) {
      try {
        await patrolLoop(db,async scheduledAt=>{
          const result=await patrol(local,db,token,undefined,undefined,undefined,scheduledAt);
          log('patrol.completed',{anomaly:result===1}); return result;
        },local.patrol.target_name,stop.signal);
      } catch { log('patrol.retry'); await pause(60000); }
    }
  }
  let server: Server | undefined;
  const jobs: Promise<void>[] = [];
  try {
    let endpoint = {};
    if (c.patrol.enabled && !stop.signal.aborted) {
      server=proxy(c.cred_proxy,token,db);
      await once(server,'listening');
      const addr=server.address();
      if(!addr || typeof addr==='string') throw Error('代理监听失败');
      const local={...c,cred_proxy:{...c.cred_proxy,port:addr.port}};
      endpoint={host:addr.address,port:addr.port};
      jobs.push(patrols(local));
    }
    log('hub.ready',{patrol:c.patrol.enabled,dreaming:c.dreaming.enabled,outbox:c.outbox.active_channels,...endpoint});
    if (c.dreaming.enabled) jobs.push(dreams());
    if (c.outbox.active_channels.length) jobs.push(outbox());
    // Keep an explicitly started daemon available until shutdown, even with all modules disabled.
    if (!jobs.length) jobs.push(waitForShutdown(stop.signal));
    await Promise.all(jobs);
  } finally {
    stop.abort();
    await Promise.allSettled(jobs);
    if(server?.listening) await new Promise<void>(done=>server!.close(()=>done()));
    signal.removeEventListener('abort',abort); db.close(); log('hub.stopped');
  }
}
if(import.meta.main) {
  const stop=new AbortController();
  process.once('SIGINT',()=>stop.abort());
  process.once('SIGTERM',()=>stop.abort());
  process.on('message',message=>{if(message==='shutdown') stop.abort();});
  try {
    const c=cliConfig();
    await serve(c,takeProxyToken(c),stop.signal);
  } catch { console.error(JSON.stringify({event:'hub.start_failed'})); process.exitCode=1; }
  finally { if (process.connected) process.disconnect(); }
}

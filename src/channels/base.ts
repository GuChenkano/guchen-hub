import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { OrcaLocal } from './orca-local.js';
import { transaction } from '../control-plane/db.js';
export interface Notice {id: number; delivery_id: string; event_key: string; message: string}
export interface ChannelAdapter {name: string; deliver(notice: Notice): void}
export class OutboxConflictError extends Error {
  constructor(id: number) { super(`本地通知 #${id} 冲突：已有文件的正文或事件身份无法匹配`); }
}
type FailureReason = 'io_error'|'inbox_conflict'|'unconfigured'|'lock_busy'|'timeout'|'runner_failed'|'retry_exhausted';
const leaseMs = 60_000;
const maxFailures = 5;
const dueFilter = "status='pending' AND next_attempt<=? AND (lease_until IS NULL OR lease_until<=?)";
export function recordFailure(db: DatabaseSync, now:number, source:'patrol'|'outbox', id:number, reason:FailureReason) {
  // 用现有审计表关联失败的业务记录；只持久化固定分类与编号。
  db.prepare('INSERT INTO audit_log(created_at,caller,action,result) VALUES(?,?,?,?)').run(now,source,reason,id);
  console.warn(JSON.stringify({source,id,reason}));
}
export class ChannelRegistry {
  readonly adapters: Map<string,ChannelAdapter>;
  constructor(adapters: ChannelAdapter[]) {
    this.adapters = new Map();
    for (const adapter of adapters) this.register(adapter);
  }
  register(adapter: ChannelAdapter) {
    if (!adapter.name || this.adapters.has(adapter.name)) throw Error('通知通道名称无效或已注册：'+adapter.name);
    this.adapters.set(adapter.name,adapter);
  }
  enqueue(db: DatabaseSync,key: string,message: string,channels: string[]) {
    for (const channel of channels)
      db.prepare('INSERT INTO outbox(event_key,channel,message,delivery_id) VALUES(?,?,?,?) ON CONFLICT(event_key,channel) DO NOTHING')
        .run(key,channel,message,randomUUID());
  }
  flush(db: DatabaseSync, time: number | (() => number) = Date.now, active?: readonly string[],
    {checkUnconfigured = false}: {checkUnconfigured?: boolean} = {}) {
    const channels = checkUnconfigured ? active : (active ?? [...this.adapters.keys()]).filter(name=>this.adapters.has(name));
    if (channels?.length===0) return;
    const channelFilter = channels ? ' AND channel IN ('+channels.map(()=>'?').join(',')+')' : '';
    const params = channels ?? [];
    const clock = typeof time === 'number' ? () => time : time;
    const at = clock();
    if (!db.prepare(`SELECT 1 FROM outbox WHERE ${dueFilter}${channelFilter} LIMIT 1`).get(at, at,...params)) return;
    const owner = randomUUID();
    const due = transaction(db, () => {
      const claimed = clock();
      return db.prepare(`UPDATE outbox SET owner=?, lease_until=? WHERE id IN (
        SELECT id FROM outbox WHERE ${dueFilter}${channelFilter} ORDER BY id LIMIT 8) RETURNING id, delivery_id, event_key, message, channel, failures`)
        .all(owner, claimed + leaseMs, claimed, claimed,...params);
    });
    due.sort((a, b) => Number(a.id) - Number(b.id));
    for (const row of due) {
      const id = Number(row.id);
      const leaseUntil = transaction(db, () => {
        const started = clock(), until = started + leaseMs;
        const held = db.prepare("UPDATE outbox SET lease_until=? WHERE id=? AND status='pending' AND owner=? AND lease_until>?")
          .run(until, id, owner, started);
        return held.changes ? until : null;
      });
      if (leaseUntil === null || clock() >= leaseUntil) continue;

      const adapter = this.adapters.get(String(row.channel));
      let failure: 'unconfigured' | 'io_error' | 'inbox_conflict' | null = adapter ? null : 'unconfigured';
      try { adapter?.deliver({id,delivery_id:String(row.delivery_id),event_key:String(row.event_key),message:String(row.message)}); }
      catch (error) { failure = error instanceof OutboxConflictError ? 'inbox_conflict' : 'io_error'; }
      const finished = clock();

      transaction(db, () => {
        if (!failure) {
          db.prepare(`UPDATE outbox SET status='delivered',owner=NULL,lease_until=NULL,last_error=NULL,terminal_reason=NULL
            WHERE id=? AND status='pending' AND owner=?`).run(id,owner);
          return;
        }
        const failures = Number(row.failures) + 1;
        const terminal = failure !== 'io_error' ? failure : failures >= maxFailures ? 'retry_exhausted' : null;
        const next = terminal ? 0 : finished + 60_000 * 2 ** (failures - 1);
        const updated = db.prepare(`UPDATE outbox SET status=?,failures=?,next_attempt=?,owner=NULL,lease_until=NULL,
          last_error=?,terminal_reason=? WHERE id=? AND status='pending' AND owner=?`)
          .run(terminal ? 'dead' : 'pending', failures, next, failure, terminal, id, owner);
        if (updated.changes) recordFailure(db, finished, 'outbox', id, terminal ?? failure);
      });
    }
  }
}

export function retryOutbox(db: DatabaseSync, id: number, now = Date.now()) {
  return transaction(db, () => {
    const row = db.prepare(`UPDATE outbox SET status='pending',failures=0,next_attempt=?,owner=NULL,lease_until=NULL,
      last_error=NULL,terminal_reason=NULL WHERE id=? AND status='dead' RETURNING *`).get(now, id);
    if (!row) throw Error(`通知 #${id} 不存在或未进入死信`);
    db.prepare("INSERT INTO audit_log(created_at,caller,action,result) VALUES(?,'outbox','redriven',?)").run(now, id);
    return row;
  });
}

export type ChannelFactory = (root: string) => ChannelAdapter;
const factories = new Map<string,ChannelFactory>([['orca-local',root=>new OrcaLocal(root)]]);
export function registerChannel(name: string, factory: ChannelFactory) {
  if (!name || factories.has(name)) throw Error('通知通道名称无效或已注册：'+name);
  factories.set(name,factory);
}
export function createChannelRegistry(root: string, active: readonly string[]) {
  return new ChannelRegistry(active.flatMap(name=>{
    const adapter = factories.get(name)?.(root);
    if (adapter && adapter.name !== name) throw Error('通知通道注册名与适配器名称不一致');
    return adapter ? [adapter] : [];
  }));
}

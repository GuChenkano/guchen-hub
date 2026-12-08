import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './db.js';

type Lease = {slot: string | null; owner: string};

export function acquire(db: DatabaseSync, lane: string, ttl: number, now = Date.now(), limit = 1): Lease | null {
  if (!Number.isSafeInteger(limit) || limit < 0) throw Error('并发上限必须为非负安全整数');
  if (limit === 0) return {slot:null,owner:''};
  return transaction(db, () => {
    // 将旧版裸泳道键视为第一槽；缩容时仍统计未到期的高编号租约。
    const active = db.prepare('SELECT lane FROM lane_locks WHERE (lane=? OR (lane>=? AND lane<?)) AND expires_at>?')
      .all(lane,lane+'#',lane+'$',now);
    if (active.length >= limit) return null;
    const used = new Set(active.map(row => row.lane === lane ? 1 : Number(String(row.lane).slice(lane.length+1))));
    let index = 1;
    while (used.has(index)) index++;
    const slot = limit === 1 ? lane : lane+'#'+index;
    const owner = randomUUID();
    db.prepare('INSERT OR REPLACE INTO lane_locks(lane,owner,expires_at) VALUES(?,?,?)').run(slot,owner,now+ttl);
    return {slot,owner};
  });
}

export function renew(db: DatabaseSync, lane: string, lease: Lease, ttl: number, now = Date.now()) {
  if (lease.slot === null) return true;
  if (lease.slot !== lane && !lease.slot.startsWith(lane+'#')) return false;
  return !!db.prepare('UPDATE lane_locks SET expires_at=? WHERE lane=? AND owner=? AND expires_at>?')
    .run(now+ttl,lease.slot,lease.owner,now).changes;
}

export function release(db: DatabaseSync, lane: string, lease: Lease) {
  if (lease.slot === lane || lease.slot?.startsWith(lane+'#'))
    db.prepare('DELETE FROM lane_locks WHERE lane=? AND owner=?').run(lease.slot,lease.owner);
}

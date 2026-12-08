import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withProcessLock } from '../control-plane/process-lock.js';
import { OutboxConflictError, type ChannelAdapter, type Notice } from './base.js';

function readIfPresent(path: string) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

export class OrcaLocal implements ChannelAdapter {
  readonly name = 'orca-local';
  readonly root: string;
  constructor(root: string) { this.root = root; }

  deliver(n: Notice) {
    const inbox = join(this.root, 'memory/inbox'), logs = join(this.root, 'logs');
    mkdirSync(logs, { recursive: true });
    withProcessLock(join(logs, 'outbox.lock'), '本地通知投递锁仍在使用', () => {
      const path = join(logs, 'outbox.jsonl');
      const identity = `outbox-${n.id}`;
      const target = join(inbox, `${identity}-${encodeURIComponent(n.delivery_id)}.md`);
      const body = `# 巡检通知\n\n${n.message}\n`;
      const hash = createHash('sha256').update(body).digest('hex');
      const key = Buffer.from(n.event_key, 'utf8').toString('base64url');
      const published = `${body}<!-- ${identity} delivery_id=${n.delivery_id} key=${key} sha256=${hash} -->\n`;
      const previous = readIfPresent(target);
      if (previous !== null && previous !== published) throw new OutboxConflictError(n.id);
      const legacy = n.delivery_id.startsWith('legacy-') && previous === null ?
        readIfPresent(join(inbox, `${identity}.md`)) : null;
      const legacyWithKey = `${body}<!-- ${identity} key=${key} sha256=${hash} -->\n`;
      const needsLegacyJournal = legacy !== null && legacy !== legacyWithKey;
      if (needsLegacyJournal && legacy !== body && legacy !== `${body}<!-- ${identity} sha256=${hash} -->\n`)
        throw new OutboxConflictError(n.id);
      if (previous === null && legacy === null) {
        mkdirSync(inbox, { recursive: true });
        const pending = `${target}.${randomUUID()}.tmp`;
        try {
          writeFileSync(pending, published, { encoding: 'utf8', flag: 'wx' });
          linkSync(pending, target);
        } finally { rmSync(pending, { force: true }); }
      }

      const journal = readIfPresent(path) ?? '';
      let recorded = false;
      let legacyMatched = false;
      for (const line of journal.split('\n')) {
        if (!line) continue;
        let saved;
        try { saved = JSON.parse(line); }
        catch { continue; } // A partial last record can be completed by a fresh append.
        if (saved?.channel !== this.name) continue;
        if (saved.delivery_id === n.delivery_id) {
          if (saved.id !== n.id || saved.event_key !== n.event_key) throw new OutboxConflictError(n.id);
          recorded = true;
        } else if (needsLegacyJournal && saved.delivery_id === undefined && saved.id === n.id) {
          if (saved.event_key !== n.event_key) throw new OutboxConflictError(n.id);
          legacyMatched = true;
        }
      }
      if (needsLegacyJournal && !legacyMatched && !recorded) throw new OutboxConflictError(n.id);
      if (recorded) return;
      const record = JSON.stringify({ id: n.id, delivery_id: n.delivery_id, event_key: n.event_key, channel: this.name });
      appendFileSync(path, (journal && !journal.endsWith('\n') ? '\n' : '') + record + '\n', 'utf8');
    }, 5_000);
  }
}

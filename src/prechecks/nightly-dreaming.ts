import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { cliConfig, type Config } from '../control-plane/config.js';
import { openDb, recordTimer, transaction } from '../control-plane/db.js';
import { auditDream, insertDraft } from '../control-plane/memory-rules.js';
import { withProcessLock } from '../control-plane/process-lock.js';

const day = 86_400_000;
const overlap = 5 * 60_000;
const timerName = 'nightly_dreaming';
const iso = (at: number) => new Date(at).toISOString();
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const compact = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, 1000);

type DreamRun = {
  id: number; occurrence_id: string; window_start: number; window_end: number; watermark_at: number | null;
  status: 'running' | 'completed' | 'failed'; draft_path: string; stats_json: string | null;
  snapshot_json: string | null; error_text: string | null; created_at: number; completed_at: number | null;
};
type Proposal = { rule_key: string; title: string; content: string };
type Evidence = {
  id: string; source_ref: string; at: number; proposal?: Proposal;
  patrol?: { fingerprint: string; summary: string; diagnosis: boolean };
};

function workflowProposal(id: string, kind: 'blocker' | 'waiver', reason: string): Proposal {
  const title = kind === 'blocker' ? '研发工单阻断' : '研发工单豁免';
  return { rule_key: `dev:${id}:${kind}`, title: title + ' ' + id, content: compact(reason) };
}

function readReport(db: DatabaseSync, start: number, end: number) {
  const bounds = [start, end] as const;
  const samples = db.prepare(`SELECT id,sampled_at,status,summary,anomaly_fingerprint,ai_status FROM patrol_runs
    WHERE sampled_at BETWEEN ? AND ? ORDER BY id`).all(...bounds);
  const sampleUpdates = db.prepare(`SELECT p.id,p.ai_status FROM patrol_runs p
    WHERE p.status='anomaly' AND p.sampled_at<? AND (p.completed_at BETWEEN ? AND ? OR EXISTS (
      SELECT 1 FROM patrol_diagnoses d WHERE d.completed_at BETWEEN ? AND ? AND d.anomaly_fingerprint=p.anomaly_fingerprint
        AND d.occurrence_id IN (p.occurrence_id,'legacy-patrol:' || p.id || ':' || p.anomaly_fingerprint)))`)
    .all(start, ...bounds, ...bounds);
  const diagnoses = db.prepare(`SELECT 'patrol_diagnoses#' || occurrence_id AS source, completed_at,
      anomaly_fingerprint, summary FROM patrol_diagnoses WHERE completed_at BETWEEN ? AND ?
    UNION ALL SELECT 'patrol_legacy_completions#' || run_id,completed_at,anomaly_fingerprint,summary
      FROM patrol_legacy_completions WHERE completed_at BETWEEN ? AND ? ORDER BY completed_at,source`).all(...bounds, ...bounds);
  const retries = db.prepare(`SELECT id,created_at FROM audit_log WHERE caller='patrol'
    AND action IN ('io_error','unconfigured','lock_busy','timeout','runner_failed')
    AND created_at BETWEEN ? AND ? ORDER BY id`).all(...bounds);
  const workflows = db.prepare(`SELECT id,updated_at,stage,blocker_note,waive_reason FROM dev_workflows
    WHERE updated_at BETWEEN ? AND ? ORDER BY id`).all(...bounds);
  const events = db.prepare(`SELECT seq,workflow_id,at,kind,to_stage,reason FROM dev_events
    WHERE at BETWEEN ? AND ? ORDER BY seq`).all(...bounds);
  const notifications = db.prepare(`SELECT id,channel,status FROM outbox WHERE created_at BETWEEN ? AND ?`).all(...bounds);
  return { samples, sampleUpdates, diagnoses, retries, workflows, events, notifications };
}

type Report = ReturnType<typeof readReport>;

function archiveReminder(db: DatabaseSync, end: number, days: number) {
  // For an approved version updated_at is its latest activation, including a rollback.
  const rules = db.prepare(`SELECT id,rule_key,version,title,last_hit_at,updated_at FROM memory_rules
    WHERE status='approved' AND updated_at<=? AND (last_hit_at IS NULL OR last_hit_at<=?)
    ORDER BY max(updated_at,coalesce(last_hit_at,updated_at)),rule_key`).all(end - days * day, end - days * day);
  return { days, rules };
}

type Snapshot = Report & { archive?: ReturnType<typeof archiveReminder> };

function patrolEvidence(row: Report['samples'][number]): Evidence {
  const source = 'patrol_runs#' + row.id;
  const item: Evidence = { id: source, source_ref: source, at: Number(row.sampled_at) };
  if (row.status === 'anomaly') item.patrol = { fingerprint: String(row.anomaly_fingerprint ?? hash(String(row.summary))),
    summary: String(row.summary), diagnosis: false };
  return item;
}

function summarize(report: Omit<Report, 'sampleUpdates'>) {
  const notifications = new Map<string, { channel: string; status: string; count: number }>();
  for (const row of report.notifications) {
    const channel = String(row.channel), status = String(row.status), key = JSON.stringify([channel, status]);
    const counts = notifications.get(key) ?? { channel, status, count: 0 };
    counts.count++;
    notifications.set(key, counts);
  }
  return { patrols: report.samples.length, anomalies: report.samples.filter(row => row.status === 'anomaly').length,
    diagnoses: report.diagnoses.length, diagnosis_retries: report.retries.length,
    notifications: [...notifications.values()].sort((a, b) => a.channel.localeCompare(b.channel) || a.status.localeCompare(b.status)),
    workflows: report.workflows.length, workflow_events: report.events.length };
}

function collectEvidence(report: Report) {
  const evidence = report.samples.map(patrolEvidence);
  for (const row of report.diagnoses) {
    const source = String(row.source);
    const item: Evidence = { id: source, source_ref: source, at: Number(row.completed_at) };
    if (row.anomaly_fingerprint) {
      item.patrol = { fingerprint: String(row.anomaly_fingerprint),
        summary: String(row.summary ?? '相同指纹的异常'), diagnosis: true };
    }
    evidence.push(item);
  }
  for (const row of report.retries) {
    const source = 'audit_log#' + row.id;
    evidence.push({ id: source, source_ref: source, at: Number(row.created_at) });
  }
  for (const row of report.workflows) {
    const id = String(row.id), source = 'dev_workflows#' + id;
    const item: Evidence = { id: source + ':' + hash(JSON.stringify(row)), source_ref: source, at: Number(row.updated_at) };
    if (row.stage === 'paused' || row.stage === 'awaiting_decision') {
      if (row.blocker_note) item.proposal = workflowProposal(id, 'blocker', String(row.blocker_note));
    } else if (row.waive_reason) item.proposal = workflowProposal(id, 'waiver', String(row.waive_reason));
    evidence.push(item);
  }
  for (const row of report.events) {
    const id = String(row.workflow_id), source = 'dev_events#' + row.seq;
    const item: Evidence = { id: source, source_ref: source, at: Number(row.at) };
    if (row.kind === 'waived') item.proposal = workflowProposal(id, 'waiver', String(row.reason));
    else if (row.kind === 'blocked' || ['paused', 'awaiting_decision'].includes(String(row.to_stage)))
      item.proposal = workflowProposal(id, 'blocker', String(row.reason));
    evidence.push(item);
  }
  return evidence;
}

function collectNotes(root: string, start: number, end: number) {
  const evidence: Evidence[] = [];
  const notes = join(root, 'memory/user-notes');
  const files = readdirSync(notes, { withFileTypes: true })
    .filter(file => file.isFile() && file.name.endsWith('.md') && file.name.toLowerCase() !== 'readme.md')
    .map(file => file.name).sort();
  for (const file of files) {
    const path = join(notes, file);
    const before = statSync(path);
    if (before.mtimeMs < start || before.mtimeMs > end) continue;
    const data = readFileSync(path), after = statSync(path);
    if (before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.size !== after.size ||
        before.ino !== after.ino) throw Error('用户笔记在采集过程中发生变化');
    const relative = 'memory/user-notes/' + file, digest = hash(data);
    const content = compact(data.toString('utf8'));
    const item: Evidence = { id: `note:${hash(relative)}:${digest}`, source_ref: relative + '#sha256=' + digest, at: before.mtimeMs };
    if (content) item.proposal = { rule_key: 'note:' + file, title: '用户笔记 ' + file, content };
    evidence.push(item);
  }
  return evidence;
}

function captureWindow(root: string, db: DatabaseSync, start: number, end: number, staleDays: number) {
  try {
    const notes = collectNotes(root, start, end);
    // Keep all report queries on one SQLite read snapshot.
    db.exec('BEGIN DEFERRED');
    let report: Snapshot;
    try { report = { ...readReport(db, start, end), archive: archiveReminder(db, end, staleDays) }; }
    finally { db.exec('ROLLBACK'); }
    return { snapshot: JSON.stringify(report), stats: summarize(report), evidence: [...collectEvidence(report), ...notes] };
  } catch (error) { return { error }; }
}

function draftCandidates(db: DatabaseSync, run: DreamRun, evidence: Evidence[], now: number) {
  const collected = new Map(evidence.map(item => [item.id, item]));
  const seen = db.prepare(`INSERT INTO dreaming_evidence_seen(evidence_id,source_ref,first_run_id)
    VALUES(?,?,?) ON CONFLICT(evidence_id) DO NOTHING`);
  const fresh = new Set(evidence.filter(item => seen.run(item.id, item.source_ref, run.id).changes).map(item => item.id));
  const patterns = new Map<string, Evidence[]>();
  const proposals = new Map<string, { proposal: Proposal; at: number; items: Evidence[] }>();
  const suggest = (item: Evidence, proposal: Proposal) => {
    if (!proposal.content) return;
    const current = proposals.get(proposal.rule_key);
    if (current?.proposal.content === proposal.content) {
      current.items.push(item);
      current.at = Math.max(current.at, item.at);
    } else if (!current || item.at >= current.at) {
      proposals.set(proposal.rule_key, { proposal, at: item.at, items: [item] });
    }
  };
  for (const item of evidence) {
    if (item.proposal) suggest(item, item.proposal);
    if (!item.patrol) continue;
    const fp = item.patrol.fingerprint;
    const group = patterns.get(fp) ?? [];
    group.push(item);
    patterns.set(fp, group);
  }
  const history = new Map<string, Evidence[]>();
  if (patterns.size && run.window_start > run.window_end - day) {
    const previous = db.prepare(`SELECT p.id,p.sampled_at,p.status,p.summary,p.anomaly_fingerprint FROM patrol_runs p
      JOIN dreaming_evidence_seen s ON s.evidence_id='patrol_runs#' || p.id
      WHERE p.status='anomaly' AND p.sampled_at>=? AND p.sampled_at<? ORDER BY p.sampled_at,p.id`)
      .all(run.window_end - day, run.window_start);
    for (const row of previous) {
      const item = patrolEvidence(row), fp = item.patrol!.fingerprint;
      if (!patterns.has(fp) || collected.has(item.id)) continue;
      const group = history.get(fp) ?? [];
      group.push(item);
      history.set(fp, group);
      collected.set(item.id, item);
    }
  }
  for (const [fp, current] of patterns) {
    if (!current.some(item => fresh.has(item.id))) continue;
    const items = [...(history.get(fp) ?? []), ...current];
    if (items.filter(item => !item.patrol!.diagnosis).length < 2 && !items.some(item => item.patrol!.diagnosis)) continue;
    const observed = items.find(item => !item.patrol!.diagnosis)?.patrol?.summary ?? items[0]!.patrol!.summary;
    const proposal = { rule_key: 'patrol:' + fp, title: '巡检异常 ' + compact(observed),
      content: '遇到相同异常时，复核当前快照和最近一次成功初诊。已观测异常为 ' + compact(observed) };
    for (const item of items) suggest(item, proposal);
  }
  let drafts = 0;
  for (const { proposal, items } of proposals.values()) {
    if (items.some(item => fresh.has(item.id)) && insertDraft(db, run.id, {
      ...proposal, evidence_ids: items.map(item => item.id)
    }, collected, now)) drafts++;
  }
  return { new_evidence: fresh.size, drafts };
}

function mergeRows(reports: Report[], field: keyof Report, key: string) {
  const rows = new Map<unknown, Report[keyof Report][number]>();
  for (const report of reports) for (const row of report[field]) rows.set(row[key], row);
  return [...rows.values()];
}

function publishDraft(root: string, db: DatabaseSync, run: DreamRun) {
  const runs = db.prepare(`SELECT window_start,window_end,snapshot_json FROM dreaming_runs
    WHERE draft_path=? AND (status='completed' OR id=?)
    ORDER BY window_end,id`).all(run.draft_path, run.id);
  const reports: Snapshot[] = runs.map(row => row.snapshot_json === null ?
    readReport(db, Number(row.window_start), Number(row.window_end)) : JSON.parse(String(row.snapshot_json)));
  const start = runs.reduce((min, row) => Math.min(min, Number(row.window_start)), run.window_start);
  const end = Number(runs.at(-1)!.window_end);
  const samples = new Map<unknown, Report['samples'][number]>();
  for (const snapshot of reports) {
    for (const row of snapshot.samples) samples.set(row.id, row);
    // Completion updates refresh samples already counted in the daily report.
    for (const update of snapshot.sampleUpdates ?? []) {
      const sample = samples.get(update.id);
      if (sample) samples.set(update.id, { ...sample, ...update });
    }
  }
  const report = {
    samples: [...samples.values()].sort((a, b) => Number(a.id) - Number(b.id)),
    diagnoses: mergeRows(reports, 'diagnoses', 'source'),
    retries: mergeRows(reports, 'retries', 'id'),
    workflows: mergeRows(reports, 'workflows', 'id'),
    events: mergeRows(reports, 'events', 'seq'),
    notifications: mergeRows(reports, 'notifications', 'id')
  };
  const stats = summarize(report);
  const lines = ['# 夜间复盘草案', '',
    `UTC 窗口：${iso(start)} 至 ${iso(end)}`,
    `完成时间水位：${iso(end)}`, '', '## 巡检',
    `共 ${stats.patrols} 次（异常 ${stats.anomalies} 次），后台初诊 ${stats.diagnoses} 次。`,
    `初诊未完成或等待重试记录 ${stats.diagnosis_retries} 条。`,
    ...report.samples.filter(row => row.status !== 'healthy').map(row => `- ${row.summary}（${row.ai_status}）`),
    '', '## 通知',
    ...stats.notifications.map(row => `- ${row.channel} / ${row.status}：${row.count} 条`), '',
    '## 研发工单', `更新工单 ${stats.workflows} 个，工单事件 ${stats.workflow_events} 条。`,
    '', '## 当日候选规则', ''];
  const rows = db.prepare(`SELECT r.*,active.version AS conflict_version FROM memory_rules r
    JOIN dreaming_runs d ON d.id=r.draft_run_id LEFT JOIN memory_rules active ON active.id=r.conflict_with_rule_id
    WHERE d.draft_path=? AND (d.snapshot_json IS NOT NULL OR d.status='completed') ORDER BY r.id`).all(run.draft_path);
  if (!rows.length) lines.push('暂无候选规则。');
  for (const row of rows) {
    lines.push(`### ${row.title}`, '', `- 规则 ${row.rule_key}@v${row.version}（ID ${row.id}，${row.status}）`,
      `- 内容 ${row.content}`, `- 证据 ID ${(JSON.parse(String(row.evidence_ids_json)) as string[]).join('、')}`,
      `- 出处 ${(JSON.parse(String(row.source_refs_json)) as string[]).join('、')}`);
    if (row.conflict_with_rule_id !== null)
      lines.push(`- 生成时与 v${row.conflict_version}（ID ${row.conflict_with_rule_id}）冲突，请对照现役规则。`);
    if (row.status === 'draft') lines.push(`- 审批 \`npm run cli -- dream-approve ${row.id}\` 或 \`npm run cli -- dream-reject ${row.id}\``);
    lines.push('');
  }
  const archive = reports.at(-1)?.archive;
  if (archive) {
    lines.push(`## 归档提醒（连续 ${archive.days} 天未命中）`, '');
    if (!archive.rules.length) lines.push('暂无需要复核的规则。');
    for (const rule of archive.rules) {
      const recentHit = rule.last_hit_at !== null && Number(rule.last_hit_at) >= Number(rule.updated_at);
      const since = recentHit ? '最后命中 ' + iso(Number(rule.last_hit_at)) : '生效 ' + iso(Number(rule.updated_at));
      lines.push(`- ${rule.rule_key}@v${rule.version}（ID ${rule.id}，${since}）${rule.title}，请人工复核是否归档。`);
    }
  }
  const path = join(root, run.draft_path), tmp = path + '.' + randomUUID() + '.tmp';
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(tmp, lines.join('\n') + '\n', { encoding: 'utf8', flag: 'wx' });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function executeDream(c: Config, db: DatabaseSync, occurrence: string, slot: number, now: number, actor: string,
  staleDays = 90, onStatus?: (status: DreamRun['status']) => void) {
  if (!Number.isSafeInteger(staleDays) || staleDays < 1 || !Number.isSafeInteger(staleDays * day))
    throw Error('未命中天数须为有效正整数');
  const readRun = () => db.prepare('SELECT * FROM dreaming_runs WHERE occurrence_id=?').get(occurrence) as DreamRun | undefined;
  const fail = (id: number, error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    const failure = code ?? (error instanceof Error ? error.message : String(error));
    db.prepare("UPDATE dreaming_runs SET status='failed',error_text=?,completed_at=? WHERE id=?").run(failure, now, id);
    auditDream(db, 'dream-run.failed', id, now, actor);
    onStatus?.('failed');
    return readRun()!;
  };
  // The dreaming process lock keeps the planned window stable during collection.
  let row = readRun();
  let lower = row?.window_start ?? now;
  const upper = row?.window_end ?? now;
  if (!row) {
    const watermark = db.prepare("SELECT max(watermark_at) AS at FROM dreaming_runs WHERE status='completed' AND watermark_at<=?")
      .get(now)?.at as number | null;
    const gap = db.prepare(`SELECT min(window_start) AS at FROM dreaming_runs
      WHERE status='failed' AND snapshot_json IS NULL AND (? IS NULL OR window_end>?) AND window_start<=?`)
      .get(watermark, watermark, now)?.at;
    lower = Math.min(watermark === null ? slot - day : watermark - overlap, Number(gap ?? now));
  }
  const collection = row && (row.status === 'completed' || row.snapshot_json) ? { ready: row } :
    captureWindow(c.root, db, lower, upper, staleDays);
  const run = transaction(db, () => {
    if ('ready' in collection) {
      onStatus?.(collection.ready.status === 'completed' ? 'completed' : 'running');
      return collection.ready;
    }
    if (!row) {
      db.prepare(`INSERT INTO dreaming_runs(occurrence_id,window_start,window_end,status,draft_path,created_at)
        VALUES(?,?,?,'running',?,?)`).run(occurrence, lower, upper, 'memory/dreaming-drafts/' + iso(slot).slice(0, 10) + '.md', now);
      row = readRun()!;
    }
    if ('error' in collection) return fail(row.id, collection.error);
    db.exec('SAVEPOINT dreaming_collection');
    try {
      const stats = { ...collection.stats, ...draftCandidates(db, row, collection.evidence, now) };
      // A running row with a committed snapshot is ready for publication.
      db.prepare(`UPDATE dreaming_runs SET status='running',stats_json=?,snapshot_json=?,error_text=NULL,completed_at=NULL
        WHERE id=?`).run(JSON.stringify(stats), collection.snapshot, row.id);
      db.exec('RELEASE dreaming_collection');
    } catch (error) {
      if (!db.isTransaction) throw error;
      db.exec('ROLLBACK TO dreaming_collection; RELEASE dreaming_collection');
      return fail(row.id, error);
    }
    onStatus?.('running');
    return readRun()!;
  });
  if (run.status === 'completed' || run.snapshot_json === null) return run;
  try { publishDraft(c.root, db, run); }
  catch (error) { return transaction(db, () => fail(run.id, error)); }
  return transaction(db, () => {
    db.prepare(`UPDATE dreaming_runs SET status='completed',watermark_at=window_end,error_text=NULL,completed_at=?
      WHERE id=?`).run(now, run.id);
    auditDream(db, 'dream-run', run.id, now, actor);
    onStatus?.('completed');
    return readRun()!;
  });
}

function withDreamLock<T>(c: Config, run: () => T) {
  const dir = join(c.root, 'runtime');
  mkdirSync(dir, { recursive: true });
  // Serialize collection through publication without holding the state DB writer during filesystem IO.
  return withProcessLock(join(dir, 'dreaming.lock'), '复盘正在运行', run, 5_000);
}

export function runDream(c: Config, db: DatabaseSync, now = Date.now(), staleDays?: number) {
  const { stats_json, snapshot_json: _snapshot, ...run } = withDreamLock(c, () => {
    const pending = db.prepare(`SELECT occurrence_id FROM dreaming_runs WHERE status<>'completed' AND occurrence_id LIKE 'manual:%'
      ORDER BY id LIMIT 1`).get()?.occurrence_id;
    return executeDream(c, db, typeof pending === 'string' ? pending : 'manual:' + randomUUID(), now, now, 'local', staleDays);
  });
  type Stats = ReturnType<typeof summarize> & ReturnType<typeof draftCandidates>;
  return { ...run, stats: stats_json === null ? null : JSON.parse(stats_json) as Stats };
}

export function dream(c: Config, now = Date.now(), existing?: DatabaseSync) {
  const db = existing ?? openDb(c.state_db,false,c.state_db !== ':memory:',c.patrol.target_name);
  try {
    const run = runDream(c, db, now);
    if (run.status !== 'completed') throw Error('夜间复盘失败：' + run.error_text);
    return join(c.root, run.draft_path);
  } finally { if (!existing) db.close(); }
}

export function runDueDream(c: Config, db: DatabaseSync, clock = Date.now) {
  return withDreamLock(c, () => {
    const now = clock();
    const timer = db.prepare('SELECT * FROM timers WHERE name=?').get(timerName)!;
    const today = Date.parse(iso(now).slice(0, 10) + 'T' + c.dreaming.utc_time + ':00Z');
    const next = Number(timer.next_run);
    if (timer.last_status === 'failed' && next > now) return { next };
    const latest = now >= today ? today : today - day;
    const pendingWindow = ['running', 'failed'].includes(String(timer.last_status)) && typeof timer.last_occurrence_id === 'string' ?
      /^nightly_dreaming:(-?\d+)$/.exec(timer.last_occurrence_id) : null;
    const window = pendingWindow ? Number(pendingWindow[1]) : latest;
    const scheduled = next === 0 ? today : today + (Math.floor(next / day) - Math.floor(today / day)) * day;
    if (!pendingWindow && timer.last_status !== 'failed' && scheduled > now) {
      if (next !== scheduled) db.prepare('UPDATE timers SET next_run=? WHERE name=?').run(scheduled, timerName);
      return { next: scheduled };
    }
    const occurrence = `${timerName}:${window}`, following = window + day;
    if (timer.last_status === 'completed' && timer.last_occurrence_id === occurrence) {
      db.prepare('UPDATE timers SET next_run=? WHERE name=?').run(following, timerName);
      return { next: following };
    }
    if (!pendingWindow && timer.catchup_policy === 'skip' && latest < today) {
      recordTimer(db, timerName, following, now, 'skipped', null, occurrence);
      return { next: following, status: 'skipped', occurrence };
    }
    let nextRun = following;
    const run = executeDream(c, db, occurrence, window, now, timerName, undefined, status => {
      nextRun = status === 'failed' ? clock() + 60_000 : status === 'running' ? now : following;
      recordTimer(db, timerName, nextRun, now, status, status === 'failed' ? 'io_error' : null, occurrence);
    });
    return { next: nextRun, status: run.status, occurrence };
  });
}

if (import.meta.main) console.log(dream(cliConfig()));

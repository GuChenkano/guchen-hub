import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './db.js';
import type { WorkflowTrack } from './config.js';

export interface LedgerEntryInput {
  projectName: string;
  branch: string;
  workflowId?: string | null | undefined;
  commitSha: string;
  changedFiles?: string[] | undefined;
  pendingI18nKeys?: string[] | undefined;
  skippedChecks?: string[] | undefined;
  dataOpsNote?: string | null | undefined;
}

export interface LedgerEntry {
  id: number;
  project_name: string;
  branch: string;
  workflow_id: string | null;
  commit_sha: string;
  changed_files: string[];
  pending_i18n_keys: string[];
  skipped_checks: string[];
  data_ops_note: string | null;
  status: 'open' | 'released' | 'dropped';
  released_by_workflow_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface LedgerSummary {
  project_name: string;
  branch: string | null;
  open_count: number;
  open_commits: string[];
  changed_files: string[];
  pending_i18n_keys: string[];
  cleared_i18n_keys: string[];
  skipped_checks: string[];
  data_ops_notes: string[];
  entries: LedgerEntry[];
}

function cleanList(items: string[] | undefined): string[] {
  if (!items) return [];
  return [...new Set(items.map(s => s.trim()).filter(Boolean))];
}

function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

export function recordLedgerEntry(db: DatabaseSync, input: LedgerEntryInput, at = Date.now()): LedgerEntry {
  const project = input.projectName.trim();
  const branch = input.branch.trim();
  const sha = input.commitSha.trim().toLowerCase();
  if (!project || !branch || !sha) throw Error('账本记录缺少 projectName、branch 或 commitSha');
  const changed = cleanList(input.changedFiles);
  const pendingI18n = cleanList(input.pendingI18nKeys);
  const skipped = cleanList(input.skippedChecks);
  const dataOps = input.dataOpsNote?.trim() || null;

  const write = () => {
    const existing = db.prepare(`SELECT id, changed_files_json, pending_i18n_keys_json, skipped_checks_json, data_ops_note
      FROM release_ledger WHERE project_name=? AND branch=? AND commit_sha=? AND status='open' ORDER BY id DESC LIMIT 1`)
      .get(project, branch, sha) as Record<string, unknown> | undefined;
    if (existing) {
      const mergedFiles = cleanList([...parseJsonArray(existing.changed_files_json), ...changed]);
      const mergedI18n = cleanList([...parseJsonArray(existing.pending_i18n_keys_json), ...pendingI18n]);
      const mergedSkipped = cleanList([...parseJsonArray(existing.skipped_checks_json), ...skipped]);
      const mergedOps = dataOps ?? (typeof existing.data_ops_note === 'string' ? existing.data_ops_note : null);
      db.prepare(`UPDATE release_ledger SET changed_files_json=?, pending_i18n_keys_json=?, skipped_checks_json=?,
        data_ops_note=?, updated_at=? WHERE id=?`)
        .run(JSON.stringify(mergedFiles), JSON.stringify(mergedI18n), JSON.stringify(mergedSkipped), mergedOps, at, existing.id as number);
      return existing.id as number;
    }
    return Number(db.prepare(`INSERT INTO release_ledger(project_name,branch,workflow_id,commit_sha,changed_files_json,
      pending_i18n_keys_json,skipped_checks_json,data_ops_note,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,'open',?,?)`)
      .run(project, branch, input.workflowId ?? null, sha, JSON.stringify(changed), JSON.stringify(pendingI18n),
        JSON.stringify(skipped), dataOps, at, at).lastInsertRowid);
  };
  const id = db.isTransaction ? write() : transaction(db, write);

  const row = db.prepare('SELECT * FROM release_ledger WHERE id=?').get(id) as Record<string, unknown>;
  return toLedgerEntry(row);
}

function toLedgerEntry(row: Record<string, unknown>): LedgerEntry {
  return {
    id: Number(row.id),
    project_name: String(row.project_name),
    branch: String(row.branch),
    workflow_id: typeof row.workflow_id === 'string' ? row.workflow_id : null,
    commit_sha: String(row.commit_sha),
    changed_files: parseJsonArray(row.changed_files_json),
    pending_i18n_keys: parseJsonArray(row.pending_i18n_keys_json),
    skipped_checks: parseJsonArray(row.skipped_checks_json),
    data_ops_note: typeof row.data_ops_note === 'string' ? row.data_ops_note : null,
    status: row.status as LedgerEntry['status'],
    released_by_workflow_id: typeof row.released_by_workflow_id === 'string' ? row.released_by_workflow_id : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at)
  };
}

export function clearI18nKeys(db: DatabaseSync, options: {
  projectName: string; branch: string; keys: string[]; reviewRef: string; reviewedBy: string;
}, at = Date.now()) {
  const project = options.projectName.trim();
  const branch = options.branch.trim();
  const keys = cleanList(options.keys);
  const reviewRef = options.reviewRef.trim();
  const by = options.reviewedBy.trim();
  if (!project || !branch) throw Error('清零四语账本需要 projectName 与 branch');
  if (!keys.length) throw Error('清零四语账本需要至少一个键');
  if (!reviewRef || !by) throw Error('清零四语账本需要 reviewRef 与 reviewedBy');

  const id = transaction(db, () => Number(db.prepare(`INSERT INTO i18n_review_receipts(project_name,branch,keys_json,review_ref,reviewed_by,created_at)
    VALUES(?,?,?,?,?,?)`).run(project, branch, JSON.stringify(keys), reviewRef, by, at).lastInsertRowid));
  return { id, project_name: project, branch, cleared_keys: keys, review_ref: reviewRef, reviewed_by: by, created_at: at };
}

export function listLedger(db: DatabaseSync, options: {
  projectName: string; branch?: string | undefined; status?: 'open' | 'released' | 'dropped' | 'all' | undefined;
}): LedgerSummary {
  const project = options.projectName.trim();
  const branch = options.branch?.trim() || null;
  const status = options.status ?? 'open';
  const where = ['project_name=?'];
  const params: (string | number)[] = [project];
  if (branch) { where.push('branch=?'); params.push(branch); }
  if (status !== 'all') { where.push('status=?'); params.push(status); }

  const rows = db.prepare(`SELECT * FROM release_ledger WHERE ${where.join(' AND ')} ORDER BY id ASC`)
    .all(...params) as unknown as Record<string, unknown>[];
  const entries = rows.map(toLedgerEntry);

  const receiptWhere = ['project_name=?'];
  const receiptParams: string[] = [project];
  if (branch) { receiptWhere.push('branch=?'); receiptParams.push(branch); }
  const receiptRows = db.prepare(`SELECT keys_json FROM i18n_review_receipts WHERE ${receiptWhere.join(' AND ')}`)
    .all(...receiptParams) as unknown as Record<string, unknown>[];
  const clearedSet = new Set(receiptRows.flatMap(r => parseJsonArray(r.keys_json)));

  const openEntries = entries.filter(e => e.status === 'open');
  const openCommits = [...new Set(openEntries.map(e => e.commit_sha))];
  const changedFiles = [...new Set(openEntries.flatMap(e => e.changed_files))];
  const rawPendingI18n = [...new Set(openEntries.flatMap(e => e.pending_i18n_keys))];
  const pendingI18n = rawPendingI18n.filter(k => !clearedSet.has(k));
  const clearedI18n = rawPendingI18n.filter(k => clearedSet.has(k));
  const skippedChecks = [...new Set(openEntries.flatMap(e => e.skipped_checks))];
  const dataOpsNotes = [...new Set(openEntries.map(e => e.data_ops_note).filter((x): x is string => Boolean(x)))];

  return {
    project_name: project,
    branch,
    open_count: openEntries.length,
    open_commits: openCommits,
    changed_files: changedFiles,
    pending_i18n_keys: pendingI18n,
    cleared_i18n_keys: clearedI18n,
    skipped_checks: skippedChecks,
    data_ops_notes: dataOpsNotes,
    entries
  };
}

export function markLedgerReleased(db: DatabaseSync, options: {
  projectName: string; branch: string; releaseWorkflowId: string;
}, at = Date.now()) {
  const res = db.prepare(`UPDATE release_ledger SET status='released', released_by_workflow_id=?, updated_at=?
    WHERE project_name=? AND branch=? AND status='open'`)
    .run(options.releaseWorkflowId, at, options.projectName.trim(), options.branch.trim());
  return Number(res.changes);
}

export interface WorkflowMetricItem {
  id: string;
  title: string;
  track: WorkflowTrack;
  project_name: string | null;
  stage: string;
  rework_count: number;
  dispatch_count: number;
  phase_ms: Record<string, number>;
  serial_worker_ms: number;
  active_wall_ms: number;
  parallel_saved_ms: number;
  end_to_end_ms: number;
}

function mergeSpanMs(intervals: [number, number][]): number {
  if (!intervals.length) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i]!;
    if (s <= curEnd) curEnd = Math.max(curEnd, e);
    else { total += curEnd - curStart; curStart = s; curEnd = e; }
  }
  return total + (curEnd - curStart);
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function computeDevMetrics(db: DatabaseSync, options: {
  projectName?: string | undefined; track?: WorkflowTrack | undefined; limit?: number | undefined;
} = {}, now = Date.now()) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (options.projectName) { where.push('project_name=?'); params.push(options.projectName.trim()); }
  if (options.track) { where.push('track=?'); params.push(options.track); }
  const limit = options.limit ?? 20;
  const sql = `SELECT * FROM dev_workflows ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY created_at DESC LIMIT ?`;
  const workflows = db.prepare(sql).all(...params, limit) as unknown as Record<string, unknown>[];

  const items: WorkflowMetricItem[] = workflows.map(w => {
    const id = String(w.id);
    const dispatches = db.prepare('SELECT step, started_at, finished_at FROM dev_dispatches WHERE workflow_id=? ORDER BY id ASC')
      .all(id) as unknown as { step: string; started_at: number; finished_at: number | null }[];
    const byStep = new Map<string, [number, number][]>();
    const allIntervals: [number, number][] = [];
    let serialMs = 0;
    for (const d of dispatches) {
      const start = Number(d.started_at);
      const end = Math.max(start, Number(d.finished_at ?? now));
      serialMs += end - start;
      allIntervals.push([start, end]);
      const list = byStep.get(d.step) ?? [];
      list.push([start, end]);
      byStep.set(d.step, list);
    }
    const phaseMs: Record<string, number> = {};
    for (const [step, ivs] of byStep.entries()) phaseMs[step] = mergeSpanMs(ivs);
    const activeWallMs = mergeSpanMs(allIntervals);
    const e2eMs = allIntervals.length
      ? Math.max(...allIntervals.map(x => x[1])) - Math.min(...allIntervals.map(x => x[0]))
      : Math.max(0, Number(w.updated_at) - Number(w.created_at));
    return {
      id,
      title: String(w.title),
      track: (w.track === 'iter' ? 'iter' : 'release') as WorkflowTrack,
      project_name: typeof w.project_name === 'string' ? w.project_name : null,
      stage: String(w.stage),
      rework_count: Number(w.rework_count ?? 0),
      dispatch_count: dispatches.length,
      phase_ms: phaseMs,
      serial_worker_ms: serialMs,
      active_wall_ms: activeWallMs,
      parallel_saved_ms: Math.max(0, serialMs - activeWallMs),
      end_to_end_ms: e2eMs
    };
  });

  const avg = (arr: number[]) => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;
  const activeArr = items.map(i => i.active_wall_ms);
  const e2eArr = items.map(i => i.end_to_end_ms);
  const savedArr = items.map(i => i.parallel_saved_ms);
  return {
    count: items.length,
    avg_active_ms: avg(activeArr),
    median_active_ms: median(activeArr),
    avg_end_to_end_ms: avg(e2eArr),
    median_end_to_end_ms: median(e2eArr),
    avg_parallel_saved_ms: avg(savedArr),
    items
  };
}

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { hasTable, transaction } from './db.js';
import { matchesPaths, normalizeChangedFiles } from './project-profile.js';

export const ruleStatuses = ['draft', 'approved', 'rejected', 'superseded', 'rolled_back', 'all'] as const;
export type RuleStatus = typeof ruleStatuses[number];
type RuleRow = {
  id: number; rule_key: string; version: number; status: Exclude<RuleStatus, 'all'>;
  title: string; content: string; evidence_ids_json: string; source_refs_json: string;
  conflict_with_rule_id: number | null; draft_run_id: number; reviewed_by: string | null;
  review_note: string | null; approved_at: number | null; created_at: number; updated_at: number;
  scope: 'global' | 'project'; project_name: string | null; roles_json: string; path_globs_json: string;
  priority: number; hit_count: number; last_hit_at: number | null;
};
type Candidate = { rule_key: string; title: string; content: string; evidence_ids: string[] };

function unpack({ evidence_ids_json, source_refs_json, roles_json, path_globs_json, ...row }: RuleRow) {
  return { ...row, evidence_ids: JSON.parse(evidence_ids_json) as string[], source_refs: JSON.parse(source_refs_json) as string[],
    roles: JSON.parse(roles_json ?? '[]') as string[], path_globs: JSON.parse(path_globs_json ?? '[]') as string[] };
}

export function listRules(db: DatabaseSync, status: RuleStatus = 'all') {
  if (!hasTable(db, 'memory_rules')) return [];
  const rows = status === 'all' ? db.prepare('SELECT * FROM memory_rules ORDER BY rule_key,version').all() :
    db.prepare('SELECT * FROM memory_rules WHERE status=? ORDER BY rule_key,version').all(status);
  return (rows as unknown as RuleRow[]).map(unpack);
}

function verifyEvidence(ids: unknown, sourceOf: (id: string) => string | undefined) {
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) throw Error('候选规则需要非空且不重复的证据 ID');
  return ids.map(id => {
    const source = typeof id === 'string' && id.trim() ? sourceOf(id) : undefined;
    if (!source) throw Error('候选规则含无效证据 ID');
    return source;
  });
}

export function insertDraft(db: DatabaseSync, runId: number, candidate: Candidate,
  collected: ReadonlyMap<string, { source_ref: string }>, now: number) {
  const lookup = db.prepare('SELECT source_ref FROM dreaming_evidence_seen WHERE evidence_id=?');
  const sources = verifyEvidence(candidate.evidence_ids, id => {
    const source = collected.get(id)?.source_ref;
    return source === lookup.get(id)?.source_ref ? source : undefined;
  });
  const latest = db.prepare('SELECT version,content FROM memory_rules WHERE rule_key=? ORDER BY version DESC LIMIT 1')
    .get(candidate.rule_key);
  const active = db.prepare("SELECT id,content FROM memory_rules WHERE rule_key=? AND status='approved'").get(candidate.rule_key);
  if (candidate.content === latest?.content || candidate.content === active?.content) return;
  return db.prepare(`INSERT INTO memory_rules(rule_key,version,status,title,content,evidence_ids_json,source_refs_json,
      conflict_with_rule_id,draft_run_id,created_at,updated_at) VALUES(?,?,'draft',?,?,?,?,?,?,?,?)`)
    .run(candidate.rule_key, Number(latest?.version ?? 0) + 1, candidate.title, candidate.content,
      JSON.stringify(candidate.evidence_ids), JSON.stringify(sources), active?.id ?? null, runId, now, now);
}

export function auditDream(db: DatabaseSync, action: string, result: number, now: number,
  actor = 'local', detail?: object) {
  db.prepare('INSERT INTO audit_log(created_at,caller,action,result,detail_json) VALUES(?,?,?,?,?)')
    .run(now, 'memory_rule', action, result, JSON.stringify({ ...detail, actor }));
}

export interface PinRuleInput {
  rule_key: string;
  title: string;
  content: string;
  scope?: 'global' | 'project' | undefined;
  project_name?: string | undefined;
  roles?: string[] | undefined;
  path_globs?: string[] | undefined;
  priority?: number | undefined;
  by?: string | undefined;
}

function filters(values: string[] = []) {
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !value.trim()))
    throw Error('roles 和 path_globs 必须为非空字符串组成的数组');
  return [...new Set(values.map(value => value.trim()))];
}

export function pinRule(db: DatabaseSync, input: PinRuleInput, now = Date.now()) {
  const actor = input.by?.trim() || 'local';
  try {
    const key = input.rule_key?.trim(), title = input.title?.trim(), content = input.content?.trim();
    if (!key || !title || !content) throw Error('rule_key、title 和 content 不能为空');
    const project = input.project_name?.trim() || null;
    const scope = input.scope ?? (project ? 'project' : 'global');
    if (scope !== 'global' && scope !== 'project' || (scope === 'project') !== Boolean(project))
      throw Error('project 作用域必须指定项目，global 作用域不能指定项目');
    const priority = input.priority ?? 100;
    if (!Number.isSafeInteger(priority)) throw Error('priority 必须为安全整数');
    const roles = filters(input.roles), globs = filters(input.path_globs);
    return transaction(db, () => {
      const latest = db.prepare('SELECT max(version) AS version FROM memory_rules WHERE rule_key=?').get(key);
      const version = Number(latest?.version ?? 0) + 1;
      const previous = db.prepare(`UPDATE memory_rules SET status='superseded',updated_at=?
        WHERE rule_key=? AND status='approved' RETURNING id`).get(now, key);
      // Keep the existing evidence and rollback checks, without advancing the nightly watermark.
      const evidence = 'memory-pin:' + randomUUID();
      const source = `memory-pin:${key}@v${version}`;
      const run = db.prepare(`INSERT INTO dreaming_runs(occurrence_id,window_start,window_end,status,draft_path,created_at,completed_at)
        VALUES(?,?,?,'completed',?,?,?)`).run(evidence, now, now, source, now, now);
      db.prepare('INSERT INTO dreaming_evidence_seen(evidence_id,source_ref,first_run_id) VALUES(?,?,?)')
        .run(evidence, source, run.lastInsertRowid);
      const row = db.prepare(`INSERT INTO memory_rules(rule_key,version,status,title,content,evidence_ids_json,source_refs_json,
        conflict_with_rule_id,draft_run_id,reviewed_by,approved_at,created_at,updated_at,scope,project_name,roles_json,path_globs_json,priority)
        VALUES(?,?,'approved',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`)
        .get(key, version, title, content, JSON.stringify([evidence]), JSON.stringify([source]), previous?.id ?? null,
          run.lastInsertRowid, actor, now, now, now, scope, project, JSON.stringify(roles), JSON.stringify(globs), priority) as unknown as RuleRow;
      auditDream(db, 'memory-pin', row.id, now, actor, { rule_key: key, version, previous_rule_id: previous?.id ?? null,
        scope, project_name: project, roles, path_globs: globs, priority, evidence_id: evidence });
      return unpack(row);
    });
  } catch (error) {
    auditDream(db, 'memory-pin.failed', 0, now, actor, { rule_key: input.rule_key });
    throw error;
  }
}

type Decision =
  | { action: 'approve' | 'reject'; id: number }
  | { action: 'rollback'; ruleKey: string; version: number };

export function reviewRule(db: DatabaseSync, decision: Decision, by?: string, note?: string, now = Date.now()) {
  const actor = by?.trim() || 'local';
  const reviewNote = note?.trim() || null;
  try {
    return transaction(db, () => {
      const target = (decision.action === 'rollback' ?
        db.prepare('SELECT * FROM memory_rules WHERE rule_key=? AND version=?').get(decision.ruleKey, decision.version) :
        db.prepare('SELECT * FROM memory_rules WHERE id=?').get(decision.id)) as RuleRow | undefined;
      if (!target) throw Error('规则版本不存在');
      if (decision.action === 'rollback') {
        if (target.approved_at === null || !['superseded', 'rolled_back'].includes(target.status))
          throw Error('只能回滚到曾经批准并已退出生效的版本');
      } else if (target.status !== 'draft') {
        throw Error('只能裁决处于 draft 状态的规则');
      }
      const status = decision.action === 'reject' ? 'rejected' : 'approved';
      let previousId = null;
      if (status === 'approved') {
        if (!db.prepare("SELECT 1 FROM dreaming_runs WHERE id=? AND status='completed'").get(target.draft_run_id))
          throw Error('规则的来源复盘尚未完成');
        const lookup = db.prepare('SELECT source_ref FROM dreaming_evidence_seen WHERE evidence_id=?');
        const sources = verifyEvidence(JSON.parse(target.evidence_ids_json), id => lookup.get(id)?.source_ref as string | undefined);
        if (JSON.stringify(sources) !== target.source_refs_json) throw Error('候选规则的证据出处不匹配');
        const previous = db.prepare(`UPDATE memory_rules SET status=?,updated_at=?
          WHERE rule_key=? AND status='approved' RETURNING id`)
          .get(decision.action === 'rollback' ? 'rolled_back' : 'superseded', now, target.rule_key);
        previousId = previous?.id ?? null;
      }
      const row = db.prepare(`UPDATE memory_rules SET status=?,reviewed_by=?,review_note=?,updated_at=?,approved_at=?
        WHERE id=? RETURNING *`).get(status, actor, reviewNote, now,
        status === 'approved' ? target.approved_at ?? now : null, target.id) as unknown as RuleRow;
      auditDream(db, 'dream-' + decision.action, target.id, now, actor,
        { rule_key: target.rule_key, version: target.version, previous_rule_id: previousId, note: reviewNote });
      return unpack(row);
    });
  } catch (error) {
    auditDream(db, `dream-${decision.action}.failed`, 0, now, actor);
    throw error;
  }
}

export interface KnowledgeOptions {
  project?: string | undefined;
  role?: string | undefined;
  files?: string[] | undefined;
  maxChars?: number | undefined;
  trackHits?: boolean | undefined;
  now?: number | undefined;
}

export function loadScopedKnowledge(db: DatabaseSync, options: KnowledgeOptions = {}) {
  if (options.trackHits && !db.isTransaction)
    return transaction(db, () => readScopedKnowledge(db, options));
  return readScopedKnowledge(db, options);
}

function readScopedKnowledge(db: DatabaseSync, options: KnowledgeOptions) {
  const { project, role, files = [], maxChars = 1200, trackHits, now = Date.now() } = options;
  if (!hasTable(db, 'memory_rules')) return { context: '', versions: [] as string[] };
  const paths = normalizeChangedFiles(files);
  const rules = listRules(db, 'approved').filter(rule =>
    (rule.scope !== 'project' || rule.project_name === project) &&
    (!rule.roles.length || role !== undefined && rule.roles.includes(role)) &&
    (!rule.path_globs.length || matchesPaths(rule.path_globs, paths)));
  rules.sort((a, b) => Number(Boolean(b.path_globs.length)) - Number(Boolean(a.path_globs.length)) ||
    Number(b.scope === 'project') - Number(a.scope === 'project') ||
    b.priority - a.priority || b.version - a.version || (a.rule_key < b.rule_key ? -1 : a.rule_key > b.rule_key ? 1 : 0));
  const result = formatKnowledge(rules, maxChars);
  if (trackHits && result.versions.length) {
    const hit = db.prepare('UPDATE memory_rules SET hit_count=hit_count+1,last_hit_at=? WHERE id=?');
    for (const row of rules.slice(0, result.versions.length)) hit.run(now, row.id);
  }
  return result;
}

export function loadApprovedKnowledge(db: DatabaseSync, maxChars = 1200) {
  const rows = hasTable(db, 'memory_rules') ? db.prepare(`SELECT rule_key,version,content FROM memory_rules
    WHERE status='approved' ORDER BY rule_key`).iterate() : [];
  return formatKnowledge(rows, maxChars);
}

function formatKnowledge(rows: Iterable<Record<string, unknown>>, maxChars: number) {
  const versions: string[] = [];
  const lines: string[] = [];
  let remaining = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  if (remaining > 0) {
    for (const row of rows) {
      const ref = `${row.rule_key}@v${row.version}`;
      const prefix = (lines.length ? '\n' : '') + ref + ' ';
      if (remaining <= prefix.length) break;
      const line = prefix + String(row.content).slice(0, remaining - prefix.length);
      versions.push(ref);
      lines.push(line);
      remaining -= line.length;
    }
  }
  return { context: lines.join(''), versions };
}

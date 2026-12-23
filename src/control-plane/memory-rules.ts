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
  priority: number; hit_count: number; last_hit_at: number | null; last_invalidated_at: number | null;
};
type Candidate = { rule_key: string; title: string; content: string; evidence_ids: string[] };

function unpack({ evidence_ids_json, source_refs_json, roles_json, path_globs_json, ...row }: RuleRow) {
  return { ...row, scope: row.scope ?? 'global', project_name: row.project_name ?? null, priority: row.priority ?? 100,
    hit_count: row.hit_count ?? 0, last_hit_at: row.last_hit_at ?? null, last_invalidated_at: row.last_invalidated_at ?? null,
    evidence_ids: JSON.parse(evidence_ids_json) as string[], source_refs: JSON.parse(source_refs_json) as string[],
    roles: JSON.parse(roles_json ?? '[]') as string[], path_globs: JSON.parse(path_globs_json ?? '[]') as string[] };
}

export function listRules(db: DatabaseSync, status: RuleStatus = 'all') {
  if (!hasTable(db, 'memory_rules')) return [];
  const rows = status === 'all' ? db.prepare('SELECT * FROM memory_rules ORDER BY rule_key,version').all() :
    db.prepare('SELECT * FROM memory_rules WHERE status=? ORDER BY rule_key,version').all(status);
  return (rows as unknown as RuleRow[]).map(unpack);
}

type RuleRef = { id: number } | { ruleKey: string; version?: number };

function findRule(db: DatabaseSync, ref: RuleRef) {
  if (!hasTable(db, 'memory_rules')) return;
  if ('id' in ref) return db.prepare('SELECT * FROM memory_rules WHERE id=?').get(ref.id) as RuleRow | undefined;
  const row = ref.version === undefined ?
    db.prepare("SELECT * FROM memory_rules WHERE rule_key=? AND status='approved'").get(ref.ruleKey) :
    db.prepare('SELECT * FROM memory_rules WHERE rule_key=? AND version=?').get(ref.ruleKey, ref.version);
  return row as RuleRow | undefined;
}

export function getRule(db: DatabaseSync, ref: RuleRef) {
  const row = findRule(db, ref);
  if (!row) throw Error('规则版本不存在');
  return unpack(row);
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
  // Suppress duplicate live/pending content, but allow fresh evidence to reopen a past review.
  const evidence = JSON.stringify(candidate.evidence_ids);
  if (db.prepare(`SELECT 1 FROM memory_rules WHERE rule_key=? AND content=?
      AND (status IN ('approved','draft') OR evidence_ids_json=?)`).get(candidate.rule_key, candidate.content, evidence)) return;
  const latest = db.prepare('SELECT max(version) AS version FROM memory_rules WHERE rule_key=?').get(candidate.rule_key);
  const active = db.prepare("SELECT id FROM memory_rules WHERE rule_key=? AND status='approved'").get(candidate.rule_key);
  return db.prepare(`INSERT INTO memory_rules(rule_key,version,status,title,content,evidence_ids_json,source_refs_json,
      conflict_with_rule_id,draft_run_id,created_at,updated_at) VALUES(?,?,'draft',?,?,?,?,?,?,?,?)`)
    .run(candidate.rule_key, Number(latest?.version ?? 0) + 1, candidate.title, candidate.content,
      evidence, JSON.stringify(sources), active?.id ?? null, runId, now, now);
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
  | { action: 'approve' | 'reject' | 'invalidate'; id: number }
  | { action: 'rollback'; ruleKey: string; version: number };

export function reviewRule(db: DatabaseSync, decision: Decision, by?: string, note?: string, now = Date.now()) {
  const actor = by?.trim() || 'local';
  const reviewNote = note?.trim() || null;
  const action = decision.action === 'invalidate' ? 'memory-invalidate' : 'dream-' + decision.action;
  try {
    return transaction(db, () => {
      const target = findRule(db, decision);
      if (!target) throw Error('规则版本不存在');
      if (decision.action === 'invalidate') {
        if (target.status !== 'approved') throw Error('只能失效当前生效的规则');
      } else if (decision.action === 'rollback') {
        if (target.approved_at === null || !['superseded', 'rolled_back'].includes(target.status))
          throw Error('只能回滚到曾经批准并已退出生效的版本');
      } else if (target.status !== 'draft') {
        throw Error('只能裁决处于 draft 状态的规则');
      }
      const status = decision.action === 'invalidate' ? 'superseded' : decision.action === 'reject' ? 'rejected' : 'approved';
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
      const row = db.prepare(`UPDATE memory_rules SET status=?,reviewed_by=?,review_note=?,updated_at=?,approved_at=?,
        last_invalidated_at=? WHERE id=? RETURNING *`).get(status, actor, reviewNote, now,
        status === 'approved' ? target.approved_at ?? now : target.approved_at,
        decision.action === 'invalidate' ? now : target.last_invalidated_at, target.id) as unknown as RuleRow;
      auditDream(db, action, target.id, now, actor,
        { rule_key: target.rule_key, version: target.version, previous_rule_id: previousId, note: reviewNote });
      return unpack(row);
    });
  } catch (error) {
    auditDream(db, action + '.failed', 0, now, actor, decision);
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

type RuleScope = Pick<KnowledgeOptions, 'project' | 'role' | 'files'>;

// Filter before taking the limit so that out-of-scope matches cannot crowd out visible rules.
function* scopedRules(db: DatabaseSync, { project, role, files = [] }: RuleScope, status: RuleStatus, terms: string[] = []) {
  if (!hasTable(db, 'memory_rules')) return;
  const paths = normalizeChangedFiles(files);
  const indexed = terms.length > 0 && hasTable(db, 'memory_rules_fts');
  const phrases: string[] = [], literals: string[] = [];
  for (const term of terms) {
    if (indexed && [...term].length >= 3) phrases.push('"' + term.replaceAll('"', '""') + '"');
    else literals.push(term.toLowerCase());
  }
  const conditions: string[] = [], params: string[] = [];
  if (status !== 'all') {
    conditions.push('r.status=?');
    params.push(status);
  }
  if (phrases.length) {
    conditions.push('memory_rules_fts MATCH ?');
    params.push(phrases.join(' AND '));
  }
  const scoped = db.prepare("SELECT 1 FROM pragma_table_info('memory_rules') WHERE name='scope'").get();
  const rows = db.prepare(`SELECT r.* FROM memory_rules r
    ${phrases.length ? 'JOIN memory_rules_fts ON memory_rules_fts.rowid=r.id' : ''}
    ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}
    ORDER BY ${scoped ? "r.path_globs_json<>'[]' DESC,r.scope='project' DESC,r.priority DESC," : ''}
      ${phrases.length ? 'memory_rules_fts.rank,' : ''} r.version DESC,r.rule_key`).iterate(...params);
  for (const row of rows) {
    if (row.scope === 'project' && row.project_name !== project) continue;
    if (literals.length) {
      const text = [row.rule_key, row.title, row.content].join('\n').toLowerCase();
      if (!literals.every(term => text.includes(term))) continue;
    }
    const rule = unpack(row as unknown as RuleRow);
    if (rule.roles.length && (role === undefined || !rule.roles.includes(role))) continue;
    if (rule.path_globs.length && !matchesPaths(rule.path_globs, paths)) continue;
    yield rule;
  }
}

export function searchRules(db: DatabaseSync, query: string,
  options: RuleScope & { status?: RuleStatus; limit?: number } = {}) {
  const { limit = 20, status = 'approved' } = options;
  if (!query.trim() || query.includes('\0') || query.length > 512) throw Error('查询须为 1 至 512 个字符');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error('返回条数须为 1 至 100 的整数');
  const terms = query.trim().split(/\s+|(?<=\p{Script=Han})(?=\w)|(?<=\w)(?=\p{Script=Han})/u);
  const results = [];
  for (const { id, rule_key, version, title, status: state } of scopedRules(db, options, status, terms)) {
    results.push({ id, rule_key, version, title, status: state });
    if (results.length === limit) break;
  }
  return results;
}

export function loadScopedKnowledge(db: DatabaseSync, options: KnowledgeOptions = {}) {
  if (options.trackHits && !db.isTransaction)
    return transaction(db, () => readScopedKnowledge(db, options));
  return readScopedKnowledge(db, options);
}

function readScopedKnowledge(db: DatabaseSync, options: KnowledgeOptions) {
  const { maxChars = 1200, trackHits, now = Date.now() } = options;
  const rules = [...scopedRules(db, options, 'approved')];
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

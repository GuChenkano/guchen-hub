import type { DatabaseSync } from 'node:sqlite';
import { hasTable, transaction } from './db.js';

export const ruleStatuses = ['draft', 'approved', 'rejected', 'superseded', 'rolled_back', 'all'] as const;
export type RuleStatus = typeof ruleStatuses[number];
type RuleRow = {
  id: number; rule_key: string; version: number; status: Exclude<RuleStatus, 'all'>;
  title: string; content: string; evidence_ids_json: string; source_refs_json: string;
  conflict_with_rule_id: number | null; draft_run_id: number; reviewed_by: string | null;
  review_note: string | null; approved_at: number | null; created_at: number; updated_at: number;
};
type Candidate = { rule_key: string; title: string; content: string; evidence_ids: string[] };

function unpack({ evidence_ids_json, source_refs_json, ...row }: RuleRow) {
  return { ...row, evidence_ids: JSON.parse(evidence_ids_json) as string[], source_refs: JSON.parse(source_refs_json) as string[] };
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

export function loadApprovedKnowledge(db: DatabaseSync, maxChars = 1200) {
  const versions: string[] = [];
  const lines: string[] = [];
  let remaining = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  if (remaining > 0 && hasTable(db, 'memory_rules')) {
    for (const row of db.prepare(`SELECT rule_key,version,content FROM memory_rules
      WHERE status='approved' ORDER BY rule_key`).iterate()) {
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

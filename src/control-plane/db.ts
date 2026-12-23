import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { loadHubEnv } from './env.js';
export function openDb(path: string, readOnly = false, requireExisting = readOnly, targetName = loadHubEnv().value('HUB_PATROL_TARGET_NAME')) {
  if (requireExisting && !existsSync(path)) throw Error('只读状态库不存在');
  if (!readOnly && !requireExisting && path !== ':memory:') mkdirSync(dirname(path),{recursive:true});
  const db = new DatabaseSync(path,{readOnly});
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
  if (readOnly) return db;
  try {
    db.exec('PRAGMA journal_mode=WAL');
    transaction(db, () => {
      db.exec(`
    CREATE TABLE IF NOT EXISTS patrol_runs (
      id INTEGER PRIMARY KEY, sampled_at INTEGER NOT NULL, status TEXT NOT NULL,
      summary TEXT NOT NULL, baseline TEXT NOT NULL, anomaly_fingerprint TEXT, ai_status TEXT NOT NULL DEFAULT 'none',
      model TEXT, completed_at INTEGER);
    CREATE TABLE IF NOT EXISTS timers(name TEXT PRIMARY KEY, next_run INTEGER NOT NULL);
    -- 旧单槽使用泳道名，多槽使用泳道名加 #编号，共用原主键和到期回收机制。
    CREATE TABLE IF NOT EXISTS lane_locks(lane TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY, event_key TEXT NOT NULL, channel TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()*1000), message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', failures INTEGER NOT NULL DEFAULT 0,
      next_attempt INTEGER NOT NULL DEFAULT 0, UNIQUE(event_key,channel));
    CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(id) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS outbox_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), namespace TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, caller TEXT NOT NULL,
      action TEXT NOT NULL, result INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS dev_workflows (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      baseline_sha TEXT NOT NULL,
      scene TEXT NOT NULL,
      dont_do TEXT NOT NULL,
      skip_research INTEGER NOT NULL DEFAULT 0,
      exempt_review INTEGER NOT NULL DEFAULT 0,
      orca_run_id TEXT,
      orca_env TEXT,
      stage TEXT NOT NULL,
      rework_count INTEGER NOT NULL DEFAULT 0,
      candidate_sha TEXT,
      verified_sha TEXT,
      verify_summary TEXT,
      review_verdict TEXT NOT NULL DEFAULT 'pending',
      reviewed_sha TEXT,
      waive_reason TEXT,
      last_progress_at INTEGER NOT NULL,
      last_progress TEXT NOT NULL,
      blocker_note TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS dev_dispatches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workflow_id TEXT NOT NULL REFERENCES dev_workflows(id),
      step TEXT NOT NULL,
      role TEXT NOT NULL,
      mode TEXT NOT NULL,
      model TEXT NOT NULL,
      effort TEXT NOT NULL,
      read_only INTEGER NOT NULL,
      orca_task_id TEXT,
      orca_dispatch_id TEXT,
      depends_on_task_id TEXT,
      target_sha TEXT,
      status TEXT NOT NULL,
      summary TEXT,
      error_text TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER);
    CREATE TABLE IF NOT EXISTS dev_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      workflow_id TEXT NOT NULL REFERENCES dev_workflows(id),
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      from_stage TEXT,
      to_stage TEXT,
      reason TEXT NOT NULL,
      detail_json TEXT);
    CREATE TABLE IF NOT EXISTS dev_ff_intents (
      workflow_id TEXT PRIMARY KEY REFERENCES dev_workflows(id),
      dispatch_id INTEGER NOT NULL REFERENCES dev_dispatches(id),
      baseline_sha TEXT NOT NULL,
      candidate_sha TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      owner TEXT NOT NULL,
      lease_until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS patrol_legacy_completions (
      run_id INTEGER PRIMARY KEY REFERENCES patrol_runs(id), completed_at INTEGER NOT NULL,
      anomaly_fingerprint TEXT, summary TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dreaming_runs (
      id INTEGER PRIMARY KEY, occurrence_id TEXT NOT NULL UNIQUE,
      window_start INTEGER NOT NULL, window_end INTEGER NOT NULL, watermark_at INTEGER,
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
      draft_path TEXT NOT NULL, stats_json TEXT, error_text TEXT, created_at INTEGER NOT NULL, completed_at INTEGER);
    CREATE TABLE IF NOT EXISTS memory_rules (
      id INTEGER PRIMARY KEY, rule_key TEXT NOT NULL, version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('draft','approved','rejected','superseded','rolled_back')),
      title TEXT NOT NULL, content TEXT NOT NULL, evidence_ids_json TEXT NOT NULL, source_refs_json TEXT NOT NULL,
      conflict_with_rule_id INTEGER REFERENCES memory_rules(id), draft_run_id INTEGER NOT NULL REFERENCES dreaming_runs(id),
      reviewed_by TEXT, review_note TEXT, approved_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(rule_key,version));
    CREATE UNIQUE INDEX IF NOT EXISTS memory_rules_active ON memory_rules(rule_key) WHERE status='approved';
    CREATE TABLE IF NOT EXISTS dreaming_evidence_seen (
      evidence_id TEXT PRIMARY KEY NOT NULL, source_ref TEXT NOT NULL, first_run_id INTEGER NOT NULL REFERENCES dreaming_runs(id));
    CREATE TABLE IF NOT EXISTS release_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_name TEXT NOT NULL,
      branch TEXT NOT NULL,
      workflow_id TEXT REFERENCES dev_workflows(id),
      commit_sha TEXT NOT NULL,
      changed_files_json TEXT NOT NULL DEFAULT '[]',
      pending_i18n_keys_json TEXT NOT NULL DEFAULT '[]',
      skipped_checks_json TEXT NOT NULL DEFAULT '[]',
      data_ops_note TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','released','dropped')),
      released_by_workflow_id TEXT REFERENCES dev_workflows(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS i18n_review_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_name TEXT NOT NULL,
      branch TEXT NOT NULL,
      keys_json TEXT NOT NULL,
      review_ref TEXT NOT NULL,
      reviewed_by TEXT NOT NULL,
      created_at INTEGER NOT NULL);
      `);
      addColumns(db, 'timers', {
        kind: "TEXT NOT NULL DEFAULT 'patrol'", catchup_policy: "TEXT NOT NULL DEFAULT 'coalesce'",
        last_run_at: 'INTEGER', last_status: 'TEXT', last_error: 'TEXT', last_occurrence_id: 'TEXT', last_diagnosis_model: 'TEXT'
      });
      db.prepare("INSERT OR IGNORE INTO timers(name,next_run,kind) VALUES(?,0,'patrol'),('nightly_dreaming',0,'dreaming')").run(targetName);
      addColumns(db, 'patrol_runs', { occurrence_id: 'TEXT', target_name: 'TEXT' });
      db.prepare('UPDATE patrol_runs SET target_name=? WHERE target_name IS NULL').run(targetName);
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS patrol_occurrence ON patrol_runs(occurrence_id)');
      migrateInbox(db);
      db.exec(`CREATE TABLE IF NOT EXISTS patrol_diagnoses (
        occurrence_id TEXT PRIMARY KEY NOT NULL, anomaly_fingerprint TEXT NOT NULL,
        completed_at INTEGER NOT NULL, model TEXT NOT NULL, read_only_enforcement TEXT)`);
      addColumns(db, 'patrol_diagnoses', { summary: 'TEXT' });
      // Freeze only the completions without a receipt for the same sample and fingerprint.
      db.exec(`INSERT INTO patrol_legacy_completions(run_id,completed_at,anomaly_fingerprint,summary)
        SELECT p.id,p.completed_at,p.anomaly_fingerprint,p.summary FROM patrol_runs p
        WHERE p.ai_status='completed' AND p.completed_at IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM patrol_diagnoses d WHERE d.anomaly_fingerprint=p.anomaly_fingerprint
          AND d.occurrence_id IN (p.occurrence_id,'legacy-patrol:' || p.id || ':' || p.anomaly_fingerprint))
        ON CONFLICT(run_id) DO NOTHING`);
      db.exec(`CREATE INDEX IF NOT EXISTS patrol_legacy_completed_at ON patrol_legacy_completions(completed_at);
        CREATE INDEX IF NOT EXISTS patrol_diagnoses_completed_at ON patrol_diagnoses(completed_at);
        CREATE INDEX IF NOT EXISTS patrol_sampled_at ON patrol_runs(sampled_at);
        CREATE INDEX IF NOT EXISTS patrol_target_history ON patrol_runs(target_name,id);
        CREATE INDEX IF NOT EXISTS dev_workflows_updated_at ON dev_workflows(updated_at);
        CREATE INDEX IF NOT EXISTS dev_events_at ON dev_events(at);
        CREATE INDEX IF NOT EXISTS dreaming_watermark ON dreaming_runs(watermark_at) WHERE status='completed';`);
      db.prepare(`UPDATE timers SET (last_run_at,last_status,last_occurrence_id) = (
        SELECT sampled_at,status,occurrence_id FROM patrol_runs WHERE target_name=? ORDER BY id DESC LIMIT 1)
        WHERE name=? AND last_occurrence_id IS NULL AND EXISTS(SELECT 1 FROM patrol_runs WHERE target_name=?)`).run(targetName,targetName,targetName);
      const previousWorkflowColumns = addColumns(db, 'dev_workflows', {
        require_verify: 'INTEGER NOT NULL DEFAULT 0', verified_evidence: 'TEXT', approved_by: 'TEXT', waived_by: 'TEXT', orca_env: 'TEXT',
        track: "TEXT NOT NULL DEFAULT 'release'", project_name: 'TEXT', source_branch: 'TEXT',
        approval_status: "TEXT NOT NULL DEFAULT 'none'", approved_release_by: 'TEXT', approved_release_at: 'INTEGER',
        approval_note: 'TEXT', rollback_sha: 'TEXT'
      });
      if (!previousWorkflowColumns.has('waived_by')) db.exec(`UPDATE dev_workflows SET reviewed_sha=candidate_sha
        WHERE review_verdict='waived' AND reviewed_sha IS NOT candidate_sha`);
      addColumns(db, 'outbox', {
        owner: 'TEXT', lease_until: 'INTEGER', last_error: 'TEXT', terminal_reason: 'TEXT', delivery_id: 'TEXT'
      });
      addColumns(db, 'audit_log', { detail_json: 'TEXT' });
      addColumns(db, 'dreaming_runs', { snapshot_json: 'TEXT' });
      addColumns(db, 'memory_rules', {
        scope: "TEXT NOT NULL DEFAULT 'global' CHECK(scope IN ('global','project'))", project_name: 'TEXT',
        roles_json: "TEXT NOT NULL DEFAULT '[]'", path_globs_json: "TEXT NOT NULL DEFAULT '[]'",
        priority: 'INTEGER NOT NULL DEFAULT 100', hit_count: 'INTEGER NOT NULL DEFAULT 0', last_hit_at: 'INTEGER',
        last_invalidated_at: 'INTEGER'
      });
      migrateMemoryIndex(db);
      const legacy = db.prepare('SELECT id,event_key,channel FROM outbox WHERE delivery_id IS NULL').all();
      if (legacy.length) {
        db.prepare('INSERT OR IGNORE INTO outbox_identity VALUES(1,?)').run(randomUUID());
        const { namespace } = db.prepare('SELECT namespace FROM outbox_identity WHERE singleton=1').get()!;
        const update = db.prepare('UPDATE outbox SET delivery_id=? WHERE id=?');
        for (const { id, event_key, channel } of legacy) {
          const hash = createHash('sha256').update(JSON.stringify([namespace, id, event_key, channel])).digest('hex');
          update.run(`legacy-${hash}`, id!);
        }
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS outbox_delivery_id ON outbox(delivery_id)');
      const previousDispatchColumns = addColumns(db, 'dev_dispatches', {
        orca_run_id: 'TEXT', orca_phase: 'TEXT', orca_request_key: 'TEXT', orca_lease_until: 'INTEGER',
        orca_request_id: 'TEXT', orca_request_on: 'TEXT', read_only_enforcement: 'TEXT',
        wave_index: 'INTEGER NOT NULL DEFAULT 1', lane_key: 'TEXT', verify_mode: 'TEXT'
      });
      db.exec(`CREATE INDEX IF NOT EXISTS release_ledger_scope ON release_ledger(project_name,branch,status);
        CREATE INDEX IF NOT EXISTS i18n_receipts_scope ON i18n_review_receipts(project_name,branch);`);
      if (!previousDispatchColumns.has('read_only_enforcement')) db.exec(`UPDATE dev_dispatches SET read_only_enforcement='orca_task_intent'
        WHERE read_only=1 AND step IN ('research','implement','review','rework') AND read_only_enforcement IS NULL`);
    });
  } catch (error) { db.close(); throw error; }
  return db;
}

function migrateMemoryIndex(db: DatabaseSync) {
  // If the source table was recreated, its triggers disappeared but the external index may still exist.
  const present = db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE
    (type='table' AND name='memory_rules_fts') OR (type='trigger' AND tbl_name='memory_rules'
      AND name IN ('memory_fts_insert','memory_fts_delete','memory_fts_update'))`).get();
  if (present?.n === 4) return;
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_rules_fts USING fts5(
      rule_key,title,content,content='memory_rules',content_rowid='id',tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS memory_fts_insert AFTER INSERT ON memory_rules BEGIN
      INSERT INTO memory_rules_fts(rowid,rule_key,title,content) VALUES(new.id,new.rule_key,new.title,new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_fts_delete AFTER DELETE ON memory_rules BEGIN
      INSERT INTO memory_rules_fts(memory_rules_fts,rowid,rule_key,title,content)
        VALUES('delete',old.id,old.rule_key,old.title,old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_fts_update AFTER UPDATE OF id,rule_key,title,content ON memory_rules BEGIN
      INSERT INTO memory_rules_fts(memory_rules_fts,rowid,rule_key,title,content)
        VALUES('delete',old.id,old.rule_key,old.title,old.content);
      INSERT INTO memory_rules_fts(rowid,rule_key,title,content) VALUES(new.id,new.rule_key,new.title,new.content);
    END;
    INSERT INTO memory_rules_fts(memory_rules_fts) VALUES('rebuild');`);
}

function migrateInbox(db: DatabaseSync) {
  const columns = db.prepare('PRAGMA table_info(events_inbox)').all();
  const hasOccurrence = columns.some(row => row.name === 'occurrence_id');
  if (hasOccurrence && !db.prepare('PRAGMA foreign_key_list(events_inbox)').all().some(row => row.from === 'occurrence_id')) return;
  if (columns.length) db.exec('ALTER TABLE events_inbox RENAME TO events_inbox_legacy');
  db.exec(`CREATE TABLE events_inbox (
    occurrence_id TEXT PRIMARY KEY NOT NULL,
    anomaly_fingerprint TEXT NOT NULL UNIQUE, run_id INTEGER NOT NULL REFERENCES patrol_runs(id),
    next_attempt INTEGER NOT NULL, lease_owner TEXT, lease_until INTEGER)`);
  if (hasOccurrence) {
    db.exec(`INSERT INTO events_inbox SELECT occurrence_id,anomaly_fingerprint,run_id,next_attempt,lease_owner,lease_until
      FROM events_inbox_legacy; DROP TABLE events_inbox_legacy`);
  } else if (columns.length) {
    // Preserve the legacy eligibility time even when it represented an in-flight lease.
    db.exec(`UPDATE patrol_runs SET occurrence_id='legacy-patrol:' || id WHERE occurrence_id IS NULL;
      INSERT INTO events_inbox(occurrence_id,anomaly_fingerprint,run_id,next_attempt)
        SELECT 'legacy-patrol:' || run_id || ':' || anomaly_fingerprint,anomaly_fingerprint,run_id,next_attempt FROM events_inbox_legacy;
      DROP TABLE events_inbox_legacy`);
  }
}

function addColumns(db: DatabaseSync, table: string, definitions: Record<string, string>) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
  for (const [column, type] of Object.entries(definitions)) {
    if (!existing.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  return existing;
}

export function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

export function recordTimer(db: DatabaseSync, name: string, next: number, at: number, status: string,
  error: string | null, occurrence: string) {
  db.prepare('UPDATE timers SET next_run=?,last_run_at=?,last_status=?,last_error=?,last_occurrence_id=? WHERE name=?')
    .run(next, at, status, error, occurrence, name);
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const value = fn(); db.exec('COMMIT'); return value; }
  catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}

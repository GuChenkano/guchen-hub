import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from './config.js';
import { resolveRole } from './config.js';
import { createWorkflow, dispatchStep, lookupWorkerDispatch, reconcileDispatch, settleDispatch } from './dev-flow.js';
import { openDb, transaction } from './db.js';
import { recordLedgerEntry } from './release-ledger.js';
import { ProcessLockBusyError, withProcessLock } from './process-lock.js';
import { assertLiveWorker, assertSettledWorker, type WorkerIdentity } from './controlled-authority.js';
import { controlledPlan, fields, hash, initializePilot, reworkJobs, saveJobs, text, type Job } from './controlled-plan.js';
import type { PilotCheckout } from './controlled-checkout.js';
import type { PilotOrca } from './controlled-orca.js';
import { verifyScoped } from '../tools/controlled-workspace.js';

type Transport = Pick<PilotOrca, 'run' | 'lookup' | 'checkCoordinator' | 'show' | 'finish' | 'stop'>;
type State = { head: string; owner: string | null; workflow: string | null; plan: string | null; paused: number;
  accepted: string | null; fingerprint: string };
type Active = Job & { model: string; effort: string; runId: string; taskId: string; dispatchId: string;
  dispatch: number; status: string; phase: string; verified: string | null; evidence: string | null;
  prepared: string | null; note: string; verdict: 'approved' | 'rejected' | null; settled: number };
type Binding = WorkerIdentity & { job: number | null; model: string; effort: string; step?: Job['step']; files: string[] };

const query = `SELECT j.*,d.status,d.orca_run_id runId,d.orca_task_id taskId,d.orca_dispatch_id dispatchId,
  d.orca_phase phase FROM jobs j JOIN dev_dispatches d ON j.dispatch=d.id`;

function summary(raw: unknown) {
  const value = text(raw, 600);
  if ((typeof raw === 'string' && /[\0-\x1f\u0085\u2028\u2029]/.test(raw)) ||
      /[A-Za-z0-9_/-]{40}|(?:password|token|secret|api.key|密钥|密码)\s*[:=]/i.test(value))
    throw Error('回执摘要含受限字段');
  return value;
}

export class ControlledBroker {
  private db: DatabaseSync;
  private opening = new WeakMap<Binding, string>();
  private disconnected = false;

  constructor(private c: Config, private checkout: PilotCheckout, private orca: Transport,
    private fingerprint: () => string, init = false, allowPause = false) {
    const db = this.db = init ? openDb(c.state_db, false, false, 'pilot') : new DatabaseSync(c.state_db);
    db.exec('PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON');
    db.function('pilot_authority', () => 1);
    try {
      if (init) initializePilot(db, fingerprint(), checkout.clean());
      if (!allowPause && this.state().fingerprint !== fingerprint()) throw Error('试点配置已变化');
    } catch (err) { db.close(); throw err; }
  }

  close() { this.db.close(); }

  disconnect() { this.disconnected = true; }

  private state() {
    return this.db.prepare('SELECT * FROM pilot').get() as unknown as State;
  }

  private enabled() {
    const p = this.state();
    if (this.disconnected || p.paused || p.fingerprint !== this.fingerprint()) throw Error('受控入口暂停或配置已变化');
    return p;
  }

  private audit(action: string, detail: string) {
    this.db.prepare('INSERT INTO history(at,action,detail) VALUES(?,?,?)').run(Date.now(), action, detail);
  }

  private job(id: number) {
    const row = this.db.prepare(query + ' WHERE j.dispatch=?').get(id) as unknown as Active | undefined;
    if (!row || row.settled || row.status !== 'running') throw Error('派单不可用');
    return row;
  }

  async identify(identity: WorkerIdentity): Promise<Binding> {
    const { sessionId, handle } = identity;
    const state = this.enabled();
    if (!/^[a-f0-9-]{32,40}$/i.test(sessionId)) throw Error('结构化身份无效');
    if (!handle) {
      if (state.owner && state.owner !== sessionId) throw Error('已有独立总协调');
      const route = resolveRole(this.c, 'implement');
      return { ...identity, job: null, model: route.model, effort: route.effort, files: this.checkout.scope.files };
    }
    if (!/^structworker_[\w-]+$/.test(handle) || !state.owner || state.owner === sessionId) throw Error('拒绝非受控 Worker');
    // Orca creates the process before worker-start returns. Task identity selects the inert
    // tool catalog. Access is deferred until the exact ready receipt has been saved by Hub.
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const row = this.orca.lookup(identity);
        const job = this.db.prepare(query + ` WHERE d.orca_task_id=? AND d.orca_run_id=? AND d.status='running'
          AND (d.orca_dispatch_id=? OR (d.orca_dispatch_id IS NULL AND d.orca_phase='worker-start'))`)
          .get(row.taskId, row.runId, row.dispatchId) as unknown as Active | undefined;
        if (job && !job.prepared && !job.settled) return {
          ...identity, job: job.dispatch, model: job.model, effort: job.effort, step: job.step, files: JSON.parse(job.files)
        };
      } catch { /* A structured terminal can appear just before resource registration. */ }
      await delay(200);
    }
    throw Error('无法识别已登记的受控 Worker');
  }

  bind(b: Binding, thread: string, resume: boolean) {
    if (!thread) throw Error('缺少线程标识');
    if (b.job === null) this.orca.checkCoordinator(b.sessionId, this.checkout.root);
    if (resume) {
      this.bound(b, thread);
      if (b.job !== null) this.live(b, thread);
      return;
    }
    if (b.job !== null) {
      const job = this.job(b.job);
      // Orca can start the child before persisting ready. No durable identity is claimed until proof arrives.
      if (job.phase !== 'ready') {
        if (this.opening.has(b)) throw Error('重复预绑定');
        this.opening.set(b, thread);
        return;
      }
      this.checkWorker(b, job);
    }
    transaction(this.db, () => {
      const p = this.enabled();
      if (b.job === null) {
        if (p.owner) throw Error('会话归属冲突');
        this.db.prepare('UPDATE pilot SET owner=?').run(b.sessionId);
      } else if (this.job(b.job).prepared) throw Error('派单已撤销');
      this.db.prepare('INSERT INTO bindings(session,handle,thread,job,model,effort) VALUES(?,?,?,?,?,?)')
        .run(b.sessionId, b.handle, thread, b.job, b.model, b.effort);
      this.audit('bound', thread);
    });
    this.opening.delete(b);
  }

  private bound(b: Binding, thread: string) {
    const p = this.enabled();
    if (!this.db.prepare(`SELECT 1 FROM bindings WHERE session=? AND handle=? AND thread=? AND job IS ?
      AND model=? AND effort=? AND revoked=0`).get(b.sessionId, b.handle, thread, b.job, b.model, b.effort) ||
        (b.job === null && p.owner !== b.sessionId)) throw Error('受控会话不匹配');
    return p;
  }

  request(b: Binding, thread: string, body: string) {
    if (b.job !== null && this.opening.get(b) === thread) {
      this.enabled();
      this.job(b.job);
      return;
    }
    this.bound(b, thread);
    if (b.job === null) {
      this.orca.checkCoordinator(b.sessionId, this.checkout.root);
      if (!body.trim() || body.length > 65536) throw Error('请求大小无效');
      this.db.prepare('INSERT INTO requests(thread,body,at) VALUES(?,?,?)').run(thread, body, Date.now());
    }
  }

  private async plan(b: Binding, thread: string, raw: unknown) {
    const { jobs, digest } = controlledPlan(this.c, this.checkout.scope, raw);
    const db = this.db;
    const p = this.bound(b, thread);
    const request = db.prepare('SELECT id FROM requests WHERE thread=? ORDER BY id DESC LIMIT 1').get(thread);
    if (!request) throw Error('缺少原始请求');
    if (p.plan) {
      if (p.plan !== digest) throw Error('本次试点已有封存计划');
      return this.status();
    }
    this.checkout.clean(p.head);
    // Seal the plan before asynchronous Git lookups so simultaneous retries cannot create two orders.
    transaction(db, () => {
      if (!db.prepare('UPDATE pilot SET plan=? WHERE plan IS NULL AND paused=0').run(digest).changes)
        throw Error('计划已被登记');
      saveJobs(db, this.c, jobs);
      this.audit('plan', JSON.stringify({ digest, request: request.id }));
    });
    await this.ensureWorkflow();
    this.bound(b, thread);
    this.advance();
    return this.status();
  }

  private async ensureWorkflow() {
    const { workflow, plan, head } = this.state();
    if (!plan || workflow) return;
    this.checkout.clean(head);
    const research = this.db.prepare("SELECT 1 FROM jobs WHERE step='research'").get();
    // bind_workflow links the newly created workflow to the sealed plan in the same transaction.
    await createWorkflow(this.db, {
      title: '受控试点 ' + plan.slice(0, 12), repo: this.checkout.root, track: 'iter',
      skipResearch: !research, exemptReview: false, requireVerify: true, baseline: head
    }, this.c);
  }

  private controlledSpec(job: Job, state: State) {
    const lines = [`受控派单 ${job.name}（${job.step}）。本单可访问文件 ${job.files}。`];
    if (job.step === 'review') {
      const verified = this.db.prepare(`SELECT 1 FROM jobs j JOIN dev_workflows w ON w.id=?
        WHERE j.step='integrate' AND j.wave=? AND j.settled=1 AND j.verified=?
          AND w.candidate_sha=j.verified AND w.verified_sha=j.verified AND w.verified_evidence=j.evidence`)
        .get(state.workflow, job.wave - 1, state.head);
      if (!verified) throw Error('审查缺少本轮候选的验证证据');
      this.checkout.clean(state.head);
      const changed = this.checkout.changed(this.baseline(), state.head);
      const requirements = this.db.prepare(`SELECT name,step,spec,files FROM jobs
        WHERE step IN ('implement','rework') AND settled=1 AND wave<? ORDER BY wave,name`).all(job.wave);
      lines.push('以下为封存的改动与返工要求，仅作审查依据。返工按时间先后排列，同一目标以最新返工要求覆盖冲突的旧要求，其余要求保留。');
      for (const item of requirements)
        lines.push(`${item.step} ${item.name} ${item.files} 要求 ${JSON.stringify(item.spec)}`);
      lines.push(`本轮候选 ${state.head} 已通过预登记核验。用 hub_read 逐一读取实际改动文件 ${JSON.stringify(changed)}。`,
        '独立判断代码是否满足当前有效要求，检查缺陷、回归风险和验证覆盖。核验通过不能替代审查。',
        '在 hub_finish 中同时提交 verdict，取值为 approved 或 rejected，并在摘要中给出依据。');
    } else {
      lines.push('本单要求 ' + JSON.stringify(job.spec));
      if (job.step === 'research') lines.push('只读取证，用 hub_read 逐一读取本单文件。');
      if (job.step === 'implement' || job.step === 'rework')
        lines.push('用 hub_read 读取已有文件，用 hub_patch 提交本单补丁，验证由后续专单执行。');
    }
    lines.push('只使用本单提供的 hub 工具。完成时仅用 hub_finish 提交单行 summary，最多 600 个字符，省略哈希、长标识和凭据。',
      '内核负责绑定候选 SHA 并发送 Orca 回执，禁止自行执行 Git 提交或另外发送回执。');
    return lines.join('\n');
  }

  advance() {
    try {
      withProcessLock(this.c.state_db + '.schedule', '调度中', () => {
        const {workflow} = this.enabled();
        if (!workflow) return;
        const pending = this.db.prepare(`SELECT * FROM jobs WHERE dispatch IS NULL
          AND wave=(SELECT min(wave) FROM jobs WHERE settled=0) ORDER BY name`).all() as unknown as Job[];
        for (const job of pending) {
          const state = this.enabled();
          dispatchStep(this.db, this.c, workflow, { step: job.step, wave: job.wave, laneKey: job.name,
            files: JSON.parse(job.files), worktree: 'path:' + this.checkout.root, verifyMode: 'scoped',
            controlledSpec: this.controlledSpec(job, state) }, this.orca.run);
        }
      });
    } catch (err) {
      if (err instanceof ProcessLockBusyError) return;
      this.audit('blocked', '派单待核对');
      throw err;
    }
  }

  private live(b: Binding, thread: string) {
    const p = this.bound(b, thread);
    if (b.job === null) throw Error('要求 Worker 身份');
    const j = this.job(b.job);
    this.checkWorker(b, j);
    return { j, p };
  }

  private checkWorker(b: Binding, j: Active) {
    if (j.prepared || j.phase !== 'ready' || !j.dispatchId || j.model !== b.model || j.effort !== b.effort ||
        j.step !== b.step || j.files !== JSON.stringify(b.files)) throw Error('执行授权未就绪');
    assertLiveWorker({ ...j, root: this.checkout.root }, b, this.orca.show(j.dispatchId));
  }

  private async coordinatorStatus(b: Binding, thread: string, raw: unknown) {
    const supplied = !!raw && typeof raw === 'object' && Object.hasOwn(raw, 'wait');
    const { wait } = fields(raw, supplied ? ['wait'] : []);
    if (supplied && typeof wait !== 'boolean') throw Error('wait 必须是布尔值');

    // Each poll is a single SQLite read. Never hold a transaction or scheduling lock over a wait.
    // A pause and recovery may both finish between samples. The history ID still invalidates that wait.
    const pending = this.db.prepare(`SELECT (SELECT count(*) FROM jobs WHERE settled=0) AS remaining,
        (SELECT coalesce(max(id),0) FROM history WHERE action='paused'
          OR (action='revoked' AND detail=b.session)) AS revocation
      FROM pilot p JOIN bindings b ON b.session=p.owner WHERE p.paused=0 AND b.revoked=0 AND b.job IS NULL
        AND b.session=? AND b.handle=? AND b.thread=? AND b.model=? AND b.effort=?`);
    const sample = (expected?: number) => {
      if (this.disconnected) throw Error('受控入口已断连');
      const row = pending.get(b.sessionId, b.handle, thread, b.model, b.effort);
      if (!row || (expected !== undefined && row.revocation !== expected)) throw Error('受控入口暂停或会话已撤权');
      return { remaining: Number(row.remaining), revocation: Number(row.revocation) };
    };
    const initial = sample();
    this.orca.checkCoordinator(b.sessionId, this.checkout.root);
    if (wait && initial.remaining > 0 && sample(initial.revocation).remaining === initial.remaining) {
      const deadline = performance.now() + 12_000;
      do {
        await delay(Math.min(200, deadline - performance.now()));
        if (sample(initial.revocation).remaining !== initial.remaining) break;
      } while (performance.now() < deadline);
      this.bound(b, thread);
      this.orca.checkCoordinator(b.sessionId, this.checkout.root);
    }
    const result = this.status();
    this.bound(b, thread);
    sample(initial.revocation);
    return result;
  }

  async invoke(b: Binding, thread: string, name: string, args: unknown) {
    if (b.job !== null && this.opening.get(b) === thread) {
      for (let n = 0; n < 100 && this.job(b.job).phase !== 'ready'; n++) await delay(100);
      if (this.job(b.job).phase !== 'ready') throw Error('派单尚待核对');
      this.bind(b, thread, false);
    }
    this.bound(b, thread);
    if (b.job === null) {
      if (name === 'hub_status') return this.coordinatorStatus(b, thread, args);
      this.orca.checkCoordinator(b.sessionId, this.checkout.root);
      if (name === 'hub_plan') return this.plan(b, thread, args);
      if (name === 'hub_decide') return this.decide(b, thread, args);
      throw Error('总协调工具未授权');
    }
    if (name === 'hub_finish') return this.finish(b, thread, args);
    if (name === 'hub_verify') {
      fields(args, []);
      const { j, p } = this.live(b, thread);
      if (j.step !== 'integrate') throw Error('仅允许验证角色');
      const { root, scope } = this.checkout;
      const head = this.checkout.clean(p.head);
      const result = await verifyScoped(root, scope.tests, scope.files);
      transaction(this.db, () => {
        this.live(b, thread);
        this.checkout.clean(head);
        const evidence = hash(JSON.stringify([j.dispatchId, head, this.checkout.testDigest(), result]));
        this.db.prepare('UPDATE jobs SET verified=?,evidence=? WHERE dispatch=?')
          .run(result.ok ? head : null, evidence, j.dispatch);
        this.audit(result.ok ? 'verified' : 'test_failed', evidence);
      });
      return result;
    }
    return transaction(this.db, () => {
      const { j } = this.live(b, thread);
      if (name === 'hub_read') {
        const {path} = fields(args, ['path']);
        return this.checkout.read(this.db, j.dispatch, b.files, text(path, 1024));
      }
      if (name === 'hub_patch' && (j.step === 'implement' || j.step === 'rework')) {
        const patch = fields(args, ['path', 'before', 'text']);
        if ((patch.before !== null && typeof patch.before !== 'string') || typeof patch.text !== 'string')
          throw Error('补丁参数不符');
        return this.checkout.stage(this.db, j.dispatch, b.files,
          {path: text(patch.path, 1024), content: patch.text, before: patch.before});
      }
      throw Error('角色工具未授权');
    });
  }

  private finish(b: Binding, thread: string, raw: unknown) {
    return withProcessLock(this.c.state_db + '.finish', '结算中', () => {
      const db = this.db;
      const args = fields(raw, b.step === 'review' ? ['summary','verdict'] : ['summary']);
      const note = summary(args.summary);
      const job = transaction(db, () => {
        const { j, p } = this.live(b, thread);
        let sha = this.checkout.clean(p.head);
        if (j.step === 'implement' || j.step === 'rework') sha = this.checkout.commit(db, j.dispatch, b.files, sha, this.baseline());
        if (j.step === 'integrate' && (!j.evidence || (j.verified !== null && j.verified !== sha)))
          throw Error('缺少当前候选验证');
        if (j.step === 'review' && args.verdict !== 'approved' && args.verdict !== 'rejected') throw Error('审查结论无效');
        if (j.step === 'research' || j.step === 'review') {
          const required = j.step === 'review' ? this.checkout.changed(this.baseline(), sha) : b.files;
          this.checkout.checkObservations(db, j.dispatch, required);
        }
        db.prepare('UPDATE jobs SET prepared=?,verdict=?,note=? WHERE dispatch=?')
          .run(sha, j.step === 'review' ? String(args.verdict) : null,
            j.step === 'integrate' ? (j.verified ? '预登记验证通过' : '预登记验证失败') : note, j.dispatch);
        db.prepare('UPDATE bindings SET revoked=1 WHERE job=?').run(j.dispatch);
        this.audit('prepared', j.dispatchId);
        return j;
      });
      this.orca.finish(b, job.taskId, job.dispatchId);
      this.settle(job.dispatch, b);
      this.advance();
      return { recorded: true };
    }, 30000);
  }

  private baseline() {
    return String(this.db.prepare('SELECT baseline_sha FROM dev_workflows WHERE id=?').get(this.state().workflow)!.baseline_sha);
  }

  private settle(dispatch: number, identity: WorkerIdentity) {
    const db = this.db;
    const j = this.job(dispatch);
    if (!j.prepared) throw Error('缺少已封存回执');
    const sha = this.checkout.clean(j.prepared);
    assertSettledWorker({ ...j, root: this.checkout.root }, identity, this.orca.show(j.dispatchId));
    const changed = j.step === 'research' ? [] : this.checkout.changed(this.baseline(), sha);
    const failedCheck = j.step === 'integrate' && !j.verified;
    const result = settleDispatch(db, this.c, j.dispatch, {
      outcome: failedCheck ? 'failed' : 'succeeded', commit: sha, verdict: j.verdict ?? undefined, summary: j.note,
      by: identity.sessionId, changedFiles: changed,
      ...(j.step === 'integrate' && !failedCheck ? { verify: '预登记验证通过', evidence: j.evidence! } : {})
    });
    if (result?.status !== (failedCheck ? 'failed' : 'succeeded')) throw Error('结算失败');
    this.recordSettlement(j, sha, changed);
  }

  private recordSettlement(j: Active, sha: string, changed: string[]) {
    const db = this.db;
    transaction(db, () => {
      if (j.step === 'implement' || j.step === 'rework') recordLedgerEntry(db, {
        projectName: 'controlled-pilot', branch: 'pilot', workflowId: this.state().workflow!,
        commitSha: sha, changedFiles: changed, skippedChecks: ['release']
      });
      if (j.step === 'integrate' && !j.verified) {
        db.prepare("UPDATE jobs SET settled=1,note='验证失败，未派审查' WHERE step='review' AND wave=? AND dispatch IS NULL")
          .run(j.wave + 1);
        db.prepare("UPDATE dev_workflows SET review_verdict='rejected',reviewed_sha=?,approved_by=NULL WHERE id=?")
          .run(sha, this.state().workflow);
      }
      db.prepare('UPDATE pilot SET head=?').run(sha);
      db.prepare('UPDATE jobs SET settled=1 WHERE dispatch=?').run(j.dispatch);
      this.audit('settled', j.dispatchId);
    });
  }

  private decide(b: Binding, thread: string, raw: unknown) {
    const {sha, decision, reason} = fields(raw, ['sha','decision','reason']);
    const note = summary(reason);
    const db = this.db;
    transaction(db, () => {
      const p = this.bound(b, thread);
      if (sha !== p.head || p.accepted || !p.workflow || db.prepare('SELECT 1 FROM jobs WHERE settled=0').get())
        throw Error('验收候选无效');
      this.checkout.clean(sha);
      const files = this.checkout.changed(this.baseline(), sha);
      const w = db.prepare('SELECT * FROM dev_workflows WHERE id=?').get(p.workflow)!;
      if (w.candidate_sha !== sha || w.reviewed_sha !== sha) throw Error('验收证据不完整');
      if (decision === 'accept' && w.review_verdict === 'approved' && w.verified_sha === sha && w.verified_evidence) {
        db.prepare('UPDATE pilot SET accepted=?').run(sha);
      } else if (decision === 'rework' && Number(w.rework_count) < this.c.dev_flow.max_rework) {
        const next = Number(db.prepare('SELECT max(wave)+1 wave FROM jobs').get()!.wave);
        db.prepare("UPDATE dev_workflows SET review_verdict='rejected',stage='review',approved_by=NULL WHERE id=?").run(p.workflow);
        saveJobs(db, this.c, reworkJobs(this.checkout.scope, next, files, note));
      } else throw Error('验收条件不满足');
      this.audit(decision, JSON.stringify({sha,note}));
    });
    if (decision === 'rework') this.advance();
    return this.status();
  }

  status() {
    const p = this.state();
    const jobs = this.db.prepare(`SELECT j.name,j.step,j.wave,j.dispatch,d.status,
      CASE WHEN j.settled=1 THEN j.note END AS worker_summary,
      CASE WHEN j.settled=1 THEN j.verdict END AS verdict,
      CASE WHEN j.settled=1 THEN j.verified END AS tested_sha,
      CASE WHEN j.settled=1 THEN j.evidence END AS test_evidence
      FROM jobs j LEFT JOIN dev_dispatches d ON d.id=j.dispatch ORDER BY j.wave,j.name`).all();
    const current = this.db.prepare('SELECT candidate_sha FROM dev_workflows WHERE id=?').get(p.workflow);
    let stale = false;
    try {
      this.checkout.clean(p.head);
      stale = p.fingerprint !== this.fingerprint();
    } catch { stale = true; }
    return { paused: !!p.paused, workflow: p.workflow, plan: p.plan, stale,
      candidate: stale ? null : current?.candidate_sha ?? null, accepted: stale ? null : p.accepted, jobs };
  }

  revoke(b: Binding) {
    this.disconnect();
    this.opening.delete(b);
    transaction(this.db, () => {
      this.db.prepare('UPDATE bindings SET revoked=1 WHERE session=? AND handle=? AND job IS ?')
        .run(b.sessionId, b.handle, b.job);
      this.audit('revoked', b.sessionId);
    });
  }

  pause() {
    const db = this.db;
    transaction(db, () => {
      db.exec('UPDATE pilot SET paused=1; UPDATE bindings SET revoked=1');
      this.audit('paused', 'operator');
    });
    const unresolved: number[] = [];
    const assigned = db.prepare(query).all() as unknown as Active[];
    for (const job of assigned) {
      try {
        if (!job.dispatchId || (job.prepared && !job.settled)) throw Error('先对账');
        this.orca.stop(job.dispatchId);
        if (!job.settled && job.status !== 'failed')
          settleDispatch(db, this.c, job.dispatch, {outcome: 'failed', error: '试点撤销'});
      } catch { unresolved.push(job.dispatch); }
    }
    return { paused: true, unresolved };
  }

  async recover() {
    const db = this.db;
    if (this.state().fingerprint !== this.fingerprint()) throw Error('试点配置已变化');
    await this.ensureWorkflow();
    withProcessLock(this.c.state_db + '.finish', '仍在结算', () => {
      const outstanding = db.prepare(query + ' WHERE j.settled=0').all() as unknown as Active[];
      for (const j of outstanding) {
        if (j.prepared) {
          const who = db.prepare('SELECT session sessionId, handle FROM bindings WHERE job=?').get(j.dispatch) as WorkerIdentity;
          if (j.status === 'succeeded' || (j.status === 'failed' && j.step === 'integrate' && !j.verified && j.evidence)) {
            const sha = this.checkout.clean(j.prepared);
            this.recordSettlement(j, sha, j.step === 'research' ? [] : this.checkout.changed(this.baseline(), sha));
          } else {
            const receipt = this.orca.show(j.dispatchId);
            if ((receipt as {dispatch?: {status?: string}}).dispatch?.status === 'dispatched') {
              assertLiveWorker({ ...j, root: this.checkout.root }, who, receipt);
              this.checkout.clean(j.prepared);
              this.orca.finish(who, j.taskId, j.dispatchId);
            }
            this.settle(j.dispatch, who);
          }
          continue;
        }
        // A recovery of an interrupted acknowledgement must leave unrelated, healthy workers alone.
        const revoked = db.prepare('SELECT 1 FROM bindings WHERE job=? AND revoked=1').get(j.dispatch);
        if (!this.state().paused && !revoked && j.status === 'running' && j.phase === 'ready') continue;
        let dispatchId = j.dispatchId;
        if (!dispatchId && j.status !== 'failed') {
          const found = lookupWorkerDispatch(db, this.c, j.dispatch, this.orca.run);
          const action = found ? {orcaDispatch: found} : {abandon:true, reason:'受控恢复前查证未启动'};
          const reconciled = reconcileDispatch(db, this.c, j.dispatch, action, this.orca.run);
          dispatchId = reconciled?.orca_dispatch_id ?? '';
        }
        if (dispatchId) {
          this.orca.stop(dispatchId);
          if (j.status !== 'failed') settleDispatch(db, this.c, j.dispatch, {outcome:'failed', error:'受控恢复撤销旧派单'});
        }
        transaction(db, () => {
          if (j.step === 'rework') {
            db.prepare('UPDATE dev_workflows SET rework_count=max(0,rework_count-1) WHERE id=?').run(this.state().workflow);
          }
          db.prepare('UPDATE bindings SET revoked=1 WHERE job=?').run(j.dispatch);
          db.prepare('UPDATE jobs SET dispatch=NULL,verified=NULL,evidence=NULL WHERE dispatch=?').run(j.dispatch);
        });
      }
      const p = this.state();
      this.checkout.clean(p.head);
      transaction(db, () => {
        db.prepare(`UPDATE dev_workflows SET stage='research' WHERE id=? AND stage='paused'
          AND EXISTS (SELECT 1 FROM jobs WHERE step='research' AND settled=0)`).run(p.workflow);
        db.exec('UPDATE pilot SET paused=0; UPDATE bindings SET revoked=0 WHERE job IS NULL');
        this.audit('recovered', 'operator');
      });
    });
    this.advance();
    return this.status();
  }
}

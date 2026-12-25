import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readScoped, writeScoped } from '../tools/controlled-workspace.js';
import { hash, type Scope } from './controlled-plan.js';

type Patch = { path: string; before: string | null; content: string };

export class PilotCheckout {
  constructor(readonly root: string, readonly scope: Scope, private env: NodeJS.ProcessEnv) {
    if (resolve(root) !== realpathSync.native(root) || !lstatSync(join(root, '.git')).isDirectory() ||
        !/^pilot\/[\w./-]+$/.test(this.git('branch', '--show-current')) || this.git('remote') ||
        resolve(this.git('rev-parse', '--show-toplevel')) !== root) throw Error('要求独立无远端的试点仓库');
    const files = [...scope.files, ...scope.tests];
    if (new Set(files.map(f => f.toLowerCase())).size !== files.length ||
        !scope.writable.every(file => scope.files.includes(file))) throw Error('登记范围冲突');
  }

  private git(...args: string[]) {
    const child = spawnSync('git', ['--literal-pathspecs', '-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false',
      '-c', 'commit.gpgsign=false', ...args], {
      cwd: this.root, encoding: 'utf8', windowsHide: true, shell: false, timeout: 15_000,
      env: { ...this.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' }
    });
    if (child.status !== 0 || child.error) throw Error('试点 Git 操作失败 ' + args[0]);
    return child.stdout.trimEnd();
  }

  clean(expected?: string) {
    const head = this.git('rev-parse', '--verify', 'HEAD');
    if ((expected && head !== expected) || this.git('status', '--porcelain', '-z', '--untracked-files=all', '--ignored') ||
        !/^pilot\//.test(this.git('branch', '--show-current'))) throw Error('候选或工作树已变化');
    return head;
  }

  changed(base: string, head: string) {
    const files = this.git('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base, head, '--').split('\0').filter(Boolean);
    if (!files.length || files.some(file => !this.scope.writable.includes(file))) throw Error('实际改动越界或为空');
    return files;
  }

  testDigest() {
    return hash(JSON.stringify(this.scope.tests.map(name => readScoped(this.root, this.scope.tests, name).sha256)));
  }

  read(db: DatabaseSync, dispatch: number, files: string[], path: string) {
    if (!files.includes(path)) throw Error('未授权的文件');
    const patch = db.prepare('SELECT content FROM patches WHERE dispatch=? AND path=?').get(dispatch, path);
    if (patch) return { text: patch.content, sha256: hash(String(patch.content)) };
    const data = readScoped(this.root, files, path);
    db.prepare('INSERT OR REPLACE INTO observations VALUES(?,?,?)').run(dispatch, path, data.sha256);
    return data;
  }

  checkObservations(db: DatabaseSync, dispatch: number, required: string[]) {
    const seen = db.prepare('SELECT digest FROM observations WHERE dispatch=? AND path=?');
    for (const path of required) {
      if (seen.get(dispatch, path)?.digest !== readScoped(this.root, required, path).sha256)
        throw Error('缺少与当前候选一致的文件读取证据');
    }
  }

  stage(db: DatabaseSync, dispatch: number, files: string[], patch: Patch) {
    const { path, before, content } = patch;
    if (!files.includes(path) || !this.scope.writable.includes(path) || typeof content !== 'string' ||
        Buffer.byteLength(content) > 524288 || content.includes('\0') || !content.isWellFormed()) throw Error('补丁无效');
    const saved = db.prepare('SELECT content FROM patches WHERE dispatch=? AND path=?').get(dispatch, path);
    const original = db.prepare('SELECT digest FROM observations WHERE dispatch=? AND path=?').get(dispatch, path);
    const expected = saved ? hash(String(saved.content)) : original?.digest ?? null;
    if (before !== expected || hash(content) === expected || before === null && lstatSync(join(this.root, path), { throwIfNoEntry: false }))
      throw Error('补丁基线冲突');
    db.prepare(`INSERT INTO patches VALUES(?,?,?,?) ON CONFLICT(dispatch,path) DO UPDATE SET content=excluded.content`)
      .run(dispatch, path, before, content);
    return { staged: true, sha256: hash(content) };
  }

  // Buffer patches until finish. Revoking a running worker discards its right to publish the buffer.
  commit(db: DatabaseSync, dispatch: number, files: string[], parent: string, baseline: string) {
    this.clean(parent);
    const patches = db.prepare('SELECT * FROM patches WHERE dispatch=? ORDER BY path').all(dispatch) as unknown as Patch[];
    if (!patches.length) throw Error('缺少修改证据');
    const originals = patches.map(patch => {
      const data = patch.before === null ? null : readScoped(this.root, files, patch.path);
      if ((data?.sha256 ?? null) !== patch.before || hash(patch.content) === patch.before)
        throw Error('文件基线已变化或补丁无差异');
      return data;
    });
    const names = patches.map(patch => patch.path);
    let written = 0;
    let staged = false;
    try {
      for (const patch of patches) {
        writeScoped(this.root, files, { ...patch, text: patch.content });
        written++;
      }
      this.git('add', '--', ...names);
      staged = true;
      if (this.git('write-tree') === this.git('rev-parse', baseline + '^{tree}'))
        throw Error('候选与工单基线没有差异');
      const date = new Date().toISOString().slice(0, 10);
      this.git('commit', '--only', '-m', '[' + date + '][FEAT] 受控试点候选 ' + dispatch, '--', ...names);
    } catch (error) {
      // Never undo an acknowledged commit or overwrite a concurrent change.
      if (this.git('rev-parse', 'HEAD') === parent && written) {
        if (staged) this.git('restore', '--staged', '--', ...names);
        for (let i = written - 1; i >= 0; i--) {
          const patch = patches[i]!;
          const before = hash(patch.content);
          if (readScoped(this.root, files, patch.path).sha256 !== before) throw Error('试点部分写入待对账');
          const original = originals[i];
          if (original) writeScoped(this.root, files, { path: patch.path, before, text: original.text });
          else unlinkSync(join(this.root, patch.path));
        }
      }
      throw error;
    }
    const candidate = this.clean();
    const changed = this.changed(parent, candidate);
    if (changed.length !== names.length || !changed.every(file => names.includes(file)) ||
        patches.some(patch => readScoped(this.root, files, patch.path).sha256 !== hash(patch.content)))
      throw Error('提交与受控补丁不符');
    return candidate;
  }
}

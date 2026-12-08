import { DatabaseSync } from 'node:sqlite';

export class ProcessLockBusyError extends Error {}

export function acquireProcessLock(path: string, busyMessage: string, waitMs = 0) {
  // The sidecar has no application data. SQLite reserves its writer lock at the OS
  // level, including on Windows, and the kernel releases it if the owner exits.
  // Keep the file in place so contenders always lock the same file.
  const lock = new DatabaseSync(path);
  try {
    lock.exec(`PRAGMA busy_timeout=${waitMs}`);
    try { lock.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if ((error as { errcode?: number }).errcode === 5) throw new ProcessLockBusyError(busyMessage, { cause: error });
      throw error;
    }
    return lock;
  } catch (error) { lock.close(); throw error; }
}

export function withProcessLock<T>(path: string, busyMessage: string, run: () => T, waitMs = 0): T {
  const lock = acquireProcessLock(path, busyMessage, waitMs);
  try { return run(); }
  finally { lock.close(); }
}

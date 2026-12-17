import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PACKAGE_ROOT } from '../control-plane/env.js';

function cleanCheckEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith('HUB_')) continue;
    env[key] = value;
  }
  return env;
}

export function runIsolatedCheck(root = PACKAGE_ROOT): number {
  const scratch = join(root, '.scratch');
  mkdirSync(scratch, { recursive: true });
  const temp = mkdtempSync(join(scratch, 'isolated-check-'));
  try {
    const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true
    });
    if (listed.status !== 0) throw Error('无法枚举仓库文件：' + listed.stderr);
    for (const rel of listed.stdout.split('\0').filter(Boolean)) {
      if (rel === '.env' || rel.startsWith('.env.') && rel !== '.env.example') continue;
      // The tracked launcher template is required by both Windows wrapper tests.
      if (rel.startsWith('runtime/') && rel !== 'runtime/bin/codex.cmd') continue;
      if (rel.startsWith('.scratch/') || rel.startsWith('node_modules/') || rel.startsWith('dist/')) continue;
      const src = join(root, rel);
      if (!existsSync(src)) continue;
      const dst = join(temp, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
    const routingFile = join(temp, 'config', 'model-routing.json');
    if (existsSync(routingFile)) {
      const route = JSON.parse(readFileSync(routingFile, 'utf8'));
      if (route?.modes?.normal) {
        route.active_mode = 'normal';
        writeFileSync(routingFile, JSON.stringify(route, null, 2), 'utf8');
      }
    }
    const modulesSrc = join(root, 'node_modules');
    if (existsSync(modulesSrc)) {
      symlinkSync(modulesSrc, join(temp, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const result = spawnSync(npm, ['run', 'check'], {
      cwd: temp, env: cleanCheckEnv(), stdio: 'inherit', shell: process.platform === 'win32', windowsHide: true
    });
    return result.status ?? 1;
  } finally {
    if (resolve(temp).startsWith(resolve(scratch))) rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exitCode = runIsolatedCheck(PACKAGE_ROOT);
}

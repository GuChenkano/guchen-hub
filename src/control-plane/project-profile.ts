import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

export interface ScopedVerifyRule {
  name: string;
  side: 'frontend' | 'backend' | 'i18n' | 'config' | 'shared';
  match_globs: string[];
  commands: string[];
  browser_check?: string | undefined;
  forbid_screenshots?: boolean | undefined;
  tracks_i18n?: boolean | undefined;
}

export interface ProjectSafetyRules {
  max_builds_per_iter: number;
  reuse_data_volume: boolean;
  protected_branches: string[];
  forbidden_commands: string[];
  scoped_lint_only?: boolean | undefined;
}

export interface ProjectProfile {
  name: string;
  default_base_branch: string;
  iter_verify: {
    default_commands: string[];
    rules: ScopedVerifyRule[];
  };
  release_verify: {
    commands: string[];
    require_i18n_review: boolean;
    require_code_review: boolean;
    require_clean_worktrees: boolean;
    require_explicit_approval: boolean;
  };
  safety_rules: ProjectSafetyRules;
}

export interface IterVerificationPlan {
  project: string;
  track: 'iter';
  verify_mode: 'scoped';
  changed_files: string[];
  sides: string[];
  single_side_direct_hotdeploy: boolean;
  matched_rules: string[];
  commands: string[];
  browser_checks: string[];
  forbid_screenshots: boolean;
  tracks_i18n: boolean;
  skipped_release_checks: string[];
  safety_rules: ProjectSafetyRules;
}

const validProjectName = /^[A-Za-z0-9._-]+$/;
const validSides = new Set(['frontend', 'backend', 'i18n', 'config', 'shared']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stringArray(value: unknown, field: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || !value.every(nonemptyString))
    throw Error(`${field} 必须为${allowEmpty ? '' : '非空'}字符串数组`);
  return value.map(item => item.trim());
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function globToRegExp(glob: string): RegExp {
  const normalized = glob.replaceAll('\\', '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  return new RegExp(out + '$', 'i');
}

export function validateProjectProfile(raw: unknown, expectedName?: string): ProjectProfile {
  if (!isRecord(raw)) throw Error('项目画像必须为 JSON 对象');
  if (!nonemptyString(raw.name) || !validProjectName.test(raw.name)) throw Error('项目画像 name 无效');
  if (expectedName && raw.name !== expectedName) throw Error(`项目画像 name (${raw.name}) 与文件名 (${expectedName}) 不一致`);
  if (!nonemptyString(raw.default_base_branch)) throw Error('项目画像缺少 default_base_branch');

  if (!isRecord(raw.iter_verify)) throw Error('项目画像缺少 iter_verify');
  const defaultCommands = stringArray(raw.iter_verify.default_commands, 'iter_verify.default_commands', true);
  if (!Array.isArray(raw.iter_verify.rules) || !raw.iter_verify.rules.length)
    throw Error('iter_verify.rules 必须为非空数组');
  const rules: ScopedVerifyRule[] = raw.iter_verify.rules.map((item, idx) => {
    if (!isRecord(item)) throw Error(`iter_verify.rules[${idx}] 必须为对象`);
    if (!nonemptyString(item.name)) throw Error(`iter_verify.rules[${idx}].name 不能为空`);
    if (typeof item.side !== 'string' || !validSides.has(item.side))
      throw Error(`iter_verify.rules[${idx}].side 无效`);
    const match_globs = stringArray(item.match_globs, `iter_verify.rules[${idx}].match_globs`);
    const commands = stringArray(item.commands, `iter_verify.rules[${idx}].commands`, true);
    if (item.browser_check !== undefined && !nonemptyString(item.browser_check))
      throw Error(`iter_verify.rules[${idx}].browser_check 必须为非空字符串`);
    for (const flag of ['forbid_screenshots', 'tracks_i18n'] as const) {
      if (item[flag] !== undefined && typeof item[flag] !== 'boolean')
        throw Error(`iter_verify.rules[${idx}].${flag} 必须为布尔值`);
    }
    return {
      name: item.name.trim(),
      side: item.side as ScopedVerifyRule['side'],
      match_globs,
      commands,
      browser_check: item.browser_check?.trim(),
      forbid_screenshots: item.forbid_screenshots as boolean | undefined,
      tracks_i18n: item.tracks_i18n as boolean | undefined
    };
  });

  if (!isRecord(raw.release_verify)) throw Error('项目画像缺少 release_verify');
  const releaseCommands = stringArray(raw.release_verify.commands, 'release_verify.commands');
  for (const flag of ['require_i18n_review', 'require_code_review', 'require_clean_worktrees', 'require_explicit_approval'] as const) {
    if (typeof raw.release_verify[flag] !== 'boolean') throw Error(`release_verify.${flag} 必须为布尔值`);
  }

  if (!isRecord(raw.safety_rules)) throw Error('项目画像缺少 safety_rules');
  const maxBuilds = raw.safety_rules.max_builds_per_iter;
  if (typeof maxBuilds !== 'number' || !Number.isSafeInteger(maxBuilds) || maxBuilds < 1)
    throw Error('safety_rules.max_builds_per_iter 必须为正整数');
  if (typeof raw.safety_rules.reuse_data_volume !== 'boolean')
    throw Error('safety_rules.reuse_data_volume 必须为布尔值');
  const protectedBranches = stringArray(raw.safety_rules.protected_branches, 'safety_rules.protected_branches');
  const forbiddenCommands = stringArray(raw.safety_rules.forbidden_commands, 'safety_rules.forbidden_commands', true);
  if (raw.safety_rules.scoped_lint_only !== undefined && typeof raw.safety_rules.scoped_lint_only !== 'boolean')
    throw Error('safety_rules.scoped_lint_only 必须为布尔值');

  return {
    name: raw.name.trim(),
    default_base_branch: raw.default_base_branch.trim(),
    iter_verify: { default_commands: defaultCommands, rules },
    release_verify: {
      commands: releaseCommands,
      require_i18n_review: raw.release_verify.require_i18n_review as boolean,
      require_code_review: raw.release_verify.require_code_review as boolean,
      require_clean_worktrees: raw.release_verify.require_clean_worktrees as boolean,
      require_explicit_approval: raw.release_verify.require_explicit_approval as boolean
    },
    safety_rules: {
      max_builds_per_iter: maxBuilds,
      reuse_data_volume: raw.safety_rules.reuse_data_volume as boolean,
      protected_branches: protectedBranches,
      forbidden_commands: forbiddenCommands,
      scoped_lint_only: raw.safety_rules.scoped_lint_only as boolean | undefined
    }
  };
}

export function loadProjectProfile(root: string, name: string): ProjectProfile {
  if (!validProjectName.test(name)) throw Error('项目名称无效：' + name);
  const resolvedRoot = realpathSync(root);
  const localPath = join(resolvedRoot, 'config', 'projects', `${name}.local.json`);
  const publicPath = join(resolvedRoot, 'config', 'projects', `${name}.json`);
  const candidate = lstatSync(localPath, { throwIfNoEntry: false })?.isFile() ? localPath : publicPath;
  if (!lstatSync(candidate, { throwIfNoEntry: false })?.isFile() || !isInside(resolvedRoot, realpathSync(candidate)))
    throw Error(`缺少项目画像：config/projects/${name}.json`);
  return validateProjectProfile(JSON.parse(readFileSync(candidate, 'utf8')), name);
}

export function listProjectProfiles(root: string): ProjectProfile[] {
  const dir = join(realpathSync(root), 'config', 'projects');
  if (!existsSync(dir)) return [];
  const names = new Set<string>();
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.local.json')) names.add(file.slice(0, -11));
    else if (file.endsWith('.json')) names.add(file.slice(0, -5));
  }
  return [...names].sort().map(name => loadProjectProfile(root, name));
}

export function resolveIterVerification(profile: ProjectProfile, changedFiles: string[]): IterVerificationPlan {
  const files = [...new Set(changedFiles.map(f => f.trim().replaceAll('\\', '/').replace(/^\.\//, '')).filter(Boolean))];
  if (!files.length) throw Error('changedFiles 不能为空');

  const commands = new Set<string>(profile.iter_verify.default_commands);
  const browserChecks = new Set<string>();
  const matchedRules: string[] = [];
  const sides = new Set<string>();
  let forbidScreenshots = false;
  let tracksI18n = false;

  const compiled = profile.iter_verify.rules.map(rule => ({
    rule,
    matchers: rule.match_globs.map(globToRegExp)
  }));
  const seenRules = new Set<string>();
  for (const file of files) {
    const hit = compiled.find(({ matchers }) => matchers.some(re => re.test(file)));
    if (!hit || seenRules.has(hit.rule.name)) continue;
    seenRules.add(hit.rule.name);
    const { rule } = hit;
    matchedRules.push(rule.name);
    sides.add(rule.side);
    for (const cmd of rule.commands) commands.add(cmd);
    if (rule.browser_check) browserChecks.add(rule.browser_check);
    if (rule.forbid_screenshots) forbidScreenshots = true;
    if (rule.tracks_i18n) tracksI18n = true;
  }

  const allIterCommands = new Set([...commands, ...browserChecks]);
  const skippedReleaseChecks = profile.release_verify.commands.filter(cmd => !allIterCommands.has(cmd));
  const codeSides = [...sides].filter(s => s === 'frontend' || s === 'backend');
  const singleSideDirectHotdeploy = codeSides.length <= 1;

  return {
    project: profile.name,
    track: 'iter',
    verify_mode: 'scoped',
    changed_files: files,
    sides: [...sides],
    single_side_direct_hotdeploy: singleSideDirectHotdeploy,
    matched_rules: matchedRules,
    commands: [...commands],
    browser_checks: [...browserChecks],
    forbid_screenshots: forbidScreenshots,
    tracks_i18n: tracksI18n,
    skipped_release_checks: skippedReleaseChecks,
    safety_rules: profile.safety_rules
  };
}

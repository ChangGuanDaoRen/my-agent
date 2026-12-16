#!/usr/bin/env node
// 迁移旧 Member 配置：保留 workspace/workshop/workspaces 旧字段不删，补充 authority.workspaces /
// workspaceMode / migration 标记；默认 dry-run，--apply 时逐个备份后原子写入。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateMemberWorkspaceBinding } from '../kernel/execution-context.mjs';

export function migrateMemberFile(file, { dryRun = true } = {}) {
  const member = JSON.parse(fs.readFileSync(file, 'utf8'));
  const result = migrateMemberWorkspaceBinding(member);
  if (!result.changed) return { file, changed: false, reason: 'no-legacy-workspace-fields' };
  if (dryRun) return { file, changed: true, dryRun: true, legacy: result.legacy, authorityWorkspaces: result.authorityWorkspaces };
  const backupDir = path.join(path.dirname(file), '..', '..', 'workspace-migration-backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backup = path.join(backupDir, `${path.basename(path.dirname(file))}.member.json.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.copyFileSync(file, backup);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(result.member, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return { file, changed: true, dryRun: false, legacy: result.legacy, authorityWorkspaces: result.authorityWorkspaces, backup };
}

export function migrateMembersRoot(root, { dryRun = true } = {}) {
  const membersDir = path.join(path.resolve(root), 'data', 'members');
  const results = [];
  if (!fs.existsSync(membersDir)) return results;
  for (const entry of fs.readdirSync(membersDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !/^m-/.test(entry.name)) continue;
    const file = path.join(membersDir, entry.name, 'member.json');
    if (!fs.existsSync(file)) continue;
    results.push(migrateMemberFile(file, { dryRun }));
  }
  return results;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const apply = args.includes('--apply');
  const rootIndex = args.indexOf('--root');
  const root = rootIndex >= 0 ? args[rootIndex + 1] : (process.env.MY_AGENT_HOME || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const results = migrateMembersRoot(root, { dryRun: !apply });
  const summary = {
    root, dryRun: !apply,
    scanned: results.length,
    migrated: results.filter((item) => item.changed).length,
    skipped: results.filter((item) => !item.changed).length,
    results,
  };
  if (json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else {
    for (const item of results.filter((r) => r.changed)) process.stdout.write(`${apply ? 'MIGRATED' : 'DRY-RUN'} ${item.file} legacy=${item.legacy.join(',')} authority=${item.authorityWorkspaces.join(',')}${item.backup ? ` backup=${item.backup}` : ''}\n`);
    process.stdout.write(`${apply ? 'APPLIED' : 'DRY-RUN'}: ${summary.migrated} changed / ${summary.scanned} members（旧字段保留；备份在 workspace-migration-backups/）\n`);
  }
}

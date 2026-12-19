// 四档权限迁移（2026-12-19）：把旧委员记录的权限档位补齐到 profile.permissionLevel。
// - 只读/兼容：旧 kind 字段原样保留（运行时不再读它，只作历史）；不删任何字段。
// - 缺 profile.permissionLevel 的（含旧 kind=central 的委员）一律补 'restricted'（权限不扩大）。
// - 已有合法档位（restricted / user / admin）保留；非法值收回 restricted。
// 默认 dry-run，只打印将做什么；--apply 才写盘，写前把原文件备份到 data/backups/permission-tiers-<时间戳>/。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : path.resolve(HERE, '..');
const MEMBERS = path.join(ROOT, 'data', 'members');
const LEVELS = ['restricted', 'executable', 'user', 'admin'];
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const BACKUP_DIR = path.join(ROOT, 'data', 'backups', `permission-tiers-${stamp}`);

function normalizeLevel(value) {
  const text = String(value ?? '').trim();
  return LEVELS.includes(text) ? text : 'restricted';
}

function main() {
  if (!fs.existsSync(MEMBERS)) {
    console.log(`没有委员目录：${MEMBERS}`);
    return 0;
  }
  const dirs = fs.readdirSync(MEMBERS, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name);
  const stats = { total: 0, changed: 0, unchanged: 0, byLevel: {} };
  const changes = [];
  for (const dir of dirs) {
    const file = path.join(MEMBERS, dir, 'member.json');
    if (!fs.existsSync(file)) continue;
    let member;
    try { member = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
      console.log(`跳过（解析失败）：${dir} ${String(error?.message ?? error)}`);
      continue;
    }
    stats.total += 1;
    const before = member?.profile?.permissionLevel;
    const after = normalizeLevel(before);
    stats.byLevel[after] = (stats.byLevel[after] ?? 0) + 1;
    if (before === after && member.profile && typeof member.profile === 'object') {
      stats.unchanged += 1;
      continue;
    }
    stats.changed += 1;
    changes.push({ dir, before: before === undefined ? '（无）' : String(before), after, kind: member.kind ?? '（无）' });
    if (APPLY) {
      const next = {
        ...member,
        profile: { ...(member.profile && typeof member.profile === 'object' && !Array.isArray(member.profile) ? member.profile : {}), permissionLevel: after },
        migration: {
          ...(member.migration && typeof member.migration === 'object' ? member.migration : {}),
          permissionTiersAt: new Date().toISOString(),
          permissionTierBefore: before === undefined ? null : before,
        },
      };
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      fs.copyFileSync(file, path.join(BACKUP_DIR, `${dir}.member.json`));
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, file);
    }
  }
  console.log(`${APPLY ? '已应用' : 'dry-run（未写盘，加 --apply 才写）'}：委员 ${stats.total} 条，将改 ${stats.changed} 条，未变 ${stats.unchanged} 条`);
  console.log('档位分布（迁移后）：', JSON.stringify(stats.byLevel));
  for (const c of changes.slice(0, 100)) console.log(`  ${c.dir}: ${c.before} → ${c.after}（旧 kind=${c.kind}）`);
  if (changes.length > 100) console.log(`  …还有 ${changes.length - 100} 条`);
  if (APPLY && stats.changed > 0) console.log(`原文件已备份到：${BACKUP_DIR}`);
  return 0;
}

process.exitCode = main();

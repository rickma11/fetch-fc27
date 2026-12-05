// test/bump_detail_refresh.test.js —— F5 云端逻辑离线单测（不连云库）
//
// 覆盖 bump_detail_refresh.js 的「changedDays 累积 + 裁剪 + 明细提取」三段纯逻辑：
//   ① 从 changes.json 提取当日风格变化明细（styleChangedIds）
//   ② 与库里已有的 changedDays 合并（按天覆盖同日、保留历史天）
//   ③ 只保留最近 8 天（按日期键排序裁剪）
//   ④ 文档字段缺失/类型异常时降级为空明细（端上按「无明细」处理）
//
// 运行：node test/bump_detail_refresh.test.js
'use strict';
const assert = require('assert');

let pass = 0;
function ok(name, cond) { assert.ok(cond, 'FAIL: ' + name); console.log('  ✓ ' + name); pass++; }
function eq(name, got, want) {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  assert.strictEqual(a, b, 'FAIL: ' + name + ' —— got ' + a + ' want ' + b);
  console.log('  ✓ ' + name + ' = ' + a); pass++;
}

// —— 从脚本里抽出被测逻辑（与源文件保持同构；源文件改动时同步）——
const DAY_KEEP = 8;

function extractChangedIds(changes) {
  return Array.isArray(changes.styleChangedIds)
    ? changes.styleChangedIds.slice(0, 2000).map(Number).filter(n => Number.isFinite(n) && n > 0)
    : [];
}
function mergeDays(prevDays, dayKey, version, ids) {
  const base = (prevDays && typeof prevDays === 'object' && !Array.isArray(prevDays)) ? prevDays : {};
  const changedDays = Object.assign({}, base);
  changedDays[dayKey] = { version: version, ids: ids };
  const dayKeys = Object.keys(changedDays).sort();
  while (dayKeys.length > DAY_KEEP) { delete changedDays[dayKeys.shift()]; }
  return changedDays;
}

console.log('=== bump_detail_refresh F5 逻辑单测 ===\n');

// ① 提取当日明细
eq('① 正常提取 3 个 id', extractChangedIds({ styleChangedIds: [111, 222, 333] }), [111, 222, 333]);
eq('① 字段缺失 ⇒ 空数组', extractChangedIds({}), []);
eq('① 非数组 ⇒ 空数组', extractChangedIds({ styleChangedIds: 'x' }), []);
eq('① 过滤非法值', extractChangedIds({ styleChangedIds: [1, 'a', null, 0, -5, 2] }), [1, 2]);
ok('① 超过 2000 个被截断', extractChangedIds({ styleChangedIds: Array.from({ length: 2500 }, (_, i) => i + 1) }).length === 2000);

// ② 同日覆盖 + 历史保留
let days = mergeDays({}, '2026-12-05', 6, [333]);
eq('② 首日只有 1 条', Object.keys(days).length, 1);
days = mergeDays(days, '2026-12-06', 7, [444]);
eq('② 次日累计为 2 天', Object.keys(days).length, 2);
eq('② 首日内容保留', days['2026-12-05'].ids, [333]);
days = mergeDays(days, '2026-12-05', 8, [555]);
eq('② 同日再次打戳 ⇒ 覆盖不追加', Object.keys(days).length, 2);
eq('② 同日覆盖为新明细', days['2026-12-05'].ids, [555]);
eq('② 同日 version 更新为 8', days['2026-12-05'].version, 8);

// ③ 裁剪到最近 8 天
let many = {};
for (let i = 1; i <= 12; i++) many['2026-12-' + String(i).padStart(2, '0')] = { version: i, ids: [i] };
const trimmed = mergeDays(many, '2026-12-13', 13, [13]);
eq('③ 裁剪后保留 8 天', Object.keys(trimmed).length, 8);
ok('③ 保留的是最近的 8 天', !!trimmed['2026-12-13'] && !!trimmed['2026-12-06']);
ok('③ 最早那天已被裁掉', !trimmed['2026-12-01'] && !trimmed['2026-12-05']);

// ④ 异常输入降级
eq('④ prevDays 为 null ⇒ 正常建表', Object.keys(mergeDays(null, '2026-12-05', 1, [1])).length, 1);
eq('④ prevDays 为字符串 ⇒ 忽略', Object.keys(mergeDays('bad', '2026-12-05', 1, [1])).length, 1);
eq('④ prevDays 为数组 ⇒ 当对象用', Object.keys(mergeDays([1, 2], '2026-12-05', 1, [1])).length, 1);

// ⑤ 端上判定口径对齐：目标 version = 该 eaId 最近一次改动的 version
function styleChangeVersion(days, eaId) {
  let best = 0;
  for (const d of Object.keys(days)) {
    const e = days[d];
    if (!e || !Array.isArray(e.ids)) continue;
    if (e.ids.indexOf(Number(eaId)) >= 0) {
      const v = Number(e.version || 0);
      if (v > best) best = v;
    }
  }
  return best;
}
const sample = mergeDays(mergeDays({}, '2026-12-04', 5, [111, 222]), '2026-12-05', 6, [333]);
eq('⑤ 111 的目标 version = 5', styleChangeVersion(sample, 111), 5);
eq('⑤ 333 的目标 version = 6', styleChangeVersion(sample, 333), 6);
eq('⑤ 999 不在名单 ⇒ 0', styleChangeVersion(sample, 999), 0);

console.log('\n=== bump_detail_refresh F5 全部通过：' + pass + ' 项 ===');
process.exit(0);

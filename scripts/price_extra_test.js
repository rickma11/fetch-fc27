// price_extra_<桶>.json 补充价格表单测（2026-12-29）
// 口径：75-79 全部 + 60-74 特殊稀有度 + 异动榜入选；只投影 eaId/pc/ps；双表隔离。
// 运行：node scripts/price_extra_test.js
const fs = require('fs');
const path = require('path');
const core = require('./market_core.js');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' | ' + extra : '')); }
}
const ids = function (d) { return d.tier.map(function (t) { return t.eaId; }); };

// ── 1) 筛选口径（合成数据）──
const built = {
  ts: 12345,
  view: {
    v: 1, ts: 12345,
    tier: [
      { eaId: 1001, overall: 79, rarity: 'Gold', pc: 650, ps: 600 },        // 75-79 全部
      { eaId: 1002, overall: 75, rarity: 'Gold', pc: 300, ps: null },        // 75-79 单平台
      { eaId: 1003, overall: 71, rarity: 'FC Pro Live', pc: 16000, ps: 15000 }, // 60-74 特殊
      { eaId: 1004, overall: 68, rarity: 'Silver', pc: 900, ps: 800 },       // 60-74 基础，非异动 ⇒ 排除
      { eaId: 1005, overall: 74, rarity: 'Rare', pc: 500, ps: 450 },         // 60-74 基础，非异动 ⇒ 排除
      { eaId: 1006, overall: 64, rarity: 'Bronze', pc: 120, ps: 110 },       // 异动铜卡 ⇒ 纳入
      { eaId: 1007, overall: 57, rarity: 'Bronze', pc: 2000, ps: 1900 },     // <60 异动 ⇒ 纳入
      { eaId: 1008, overall: 72, rarity: 'FC Pro Live', pc: null, ps: 7000 } // 特殊 + 单平台
    ]
  }
};
const alerts = { alerts: [{ eaId: 1006 }, { eaId: 1007 }, { eaId: 1001 }] }; // 1001 与 75-79 重叠
const ex = core.extraSnapshot(built, alerts);

ok(ex.v === 1 && ex.ts === 12345, '快照带 v/ts');
ok(ids(ex).join(',') === '1001,1002,1003,1006,1007,1008',
  '筛选=75-79全部 + 60-74特殊 + 异动（去重）', ids(ex).join(','));
ok(ex.tier.every(function (t) { return Object.keys(t).sort().join(',') === 'eaId,pc,ps'; }),
  '条目只含 eaId/pc/ps 三字段（与 price_view 同构）');
ok(ex.tier[1].ps === null && ex.tier[5].pc === null, 'null 价如实保留（不写 0）');
ok(new Set(ids(ex)).size === ex.tier.length, 'eaId 无重复');
ok(ex.tier[0].pc === 650 && ex.tier[2].pc === 16000, '价格与 original 一致');
ok(core.extraSnapshot(built, null).tier.length === 4, '无 alerts 时仍含 75-79(2) + 60-74 特殊(2)');
ok(core.extraSnapshot(null, null).tier.length === 0, '空 built 安全返回空表');
ok(core.extraSnapshot(built, { alerts: [] }).ts === 12345, '空 alerts 保留 ts');

// ── 2) 大小写 / 特殊稀有度泛化 ──
const ex2 = core.extraSnapshot({ ts: 2, view: { tier: [
  { eaId: 2001, overall: 71, rarity: 'silver', pc: 100, ps: 100 },
  { eaId: 2002, overall: 71, rarity: 'fc pro live', pc: 16000, ps: 16000 },
  { eaId: 2003, overall: 71, rarity: 'Special', pc: 20000, ps: 20000 },
  { eaId: 2004, overall: 71, rarity: '', pc: 300, ps: 300 }
] } }, { alerts: [{ eaId: 2001 }] });
ok(ids(ex2).join(',') === '2001,2002,2003', '基础稀有度大小写不误判；新活动特殊卡自动纳入；空 rarity 不误收',
  ids(ex2).join(','));

// ── 3) 真实名册规模体积上界（19186 人，模拟全员有价 + 4568 异动）──
const rosterPath = path.resolve(__dirname, '../cloud-data/fc27/roster_under80.json');
if (fs.existsSync(rosterPath)) {
  const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf8')).players || [];
  const rows = roster.map(function (p, i) {
    return { eaId: p.eaId, overall: p.overall, rarity: p.rarity, pc: 100 + (i % 900), ps: 90 + (i % 900) };
  });
  const alertRows = rows.filter(function (_, i) { return i % 4 === 0; }).map(function (r) { return { eaId: r.eaId }; });
  const big = core.extraSnapshot({ ts: 3, view: { tier: rows } }, { alerts: alertRows });
  const kb = Buffer.byteLength(JSON.stringify(big)) / 1024;
  ok(big.tier.length > 6000 && big.tier.length < 12000, '真实名册筛选量级合理 (' + big.tier.length + ')');
  ok(kb < 600, '补充表体积 < 600KB（实测 ' + kb.toFixed(0) + 'KB）');
}

console.log('\n=== 结果 ===\n  PASS=' + pass + '  FAIL=' + fail);
process.exit(fail ? 1 : 0);

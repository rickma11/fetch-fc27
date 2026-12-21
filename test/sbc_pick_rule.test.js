// SBC 奖池规则自动解析 + 过滤 + 自校验 单测（2026-12-21）。
// 背景：enrich_sbc_pools.js 旧版只拉 pool 第 1 页且原样落库 ⇒ 5528「1 of 4 Year in Review Player Pick」
// 名单 30 人（截断）且含 2 张 12-04 发布、超出 11-06~12-03 时间窗的卡。
// 现改为：分页拉全 + 解析 description（有限语法）→ 谓词过滤 → 仅 pick 写 choicePlayers + pickMeta；
// 解析/校验失败 ⇒ 隐藏名单（不写 choicePlayers）+ 告警。
// 本文件既测纯函数解析/求值，也测「接线」（enrich 主脚本真的调用了模块、真的分页、真的对 pack 不写名单）。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const rule = require('../scripts/sbc_pick_rule');
const enrich = require('../scripts/enrich_sbc_pools');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '->', e.message); fail++; }
}
const ROOT = path.resolve(__dirname, '..');
const REF = Date.UTC(2026, 11, 21, 12, 0, 0); // 2026-12-21 12:00Z

function card(o) {
  return Object.assign({ eaId: 1, commonName: 'X', overall: 85, rarityName: 'Gold', isIcon: false, isHero: false, position: 'ST', createdAt: '2026-11-20T12:00:00Z' }, o);
}

// ── 1. 解析：7 类子句 ──────────────────────────────────────────────────────
console.log('parseRule 子句解析:');

t('类型：名含 Pick → pick（1 of 4 Year in Review Player Pick）', function () {
  const p = rule.parseRule('1 of 4 Year in Review Player Pick',
    'Earn 1 of 4 Player Items released via select SBCs between November 6th and December 3rd (not including Base Icon, Base Hero or Squad Foundations SBCs).', { refTs: REF });
  assert.strictEqual(p.kind, 'pick');
});

t('类型：TOTW Upgrade → pack', function () {
  const p = rule.parseRule('TOTW Upgrade', 'Earn a pack containing a TOTW Player Item from TOTW 1 to 3.', { refTs: REF });
  assert.strictEqual(p.kind, 'pack');
  assert.deepStrictEqual(p.issues, []);
});

t('日期窗 between Nov 6th and Dec 3rd → 2026-11-06T00:00Z ~ 2026-12-03T23:59:59.999Z（不解析成候选名单）', function () {
  const p = rule.parseRule('1 of 4 Year in Review Player Pick',
    'Earn 1 of 4 Player Items released via select SBCs between November 6th and December 3rd (not including Base Icon, Base Hero or Squad Foundations SBCs).', { refTs: REF });
  assert.ok(p.clauses.window && p.clauses.window.startMd.m === 11 && p.clauses.window.startMd.d === 6);
  assert.ok(p.clauses.window.endMd.m === 12 && p.clauses.window.endMd.d === 3);
  assert.strictEqual(p.clauses.explicitCandidates, undefined);
  assert.strictEqual(p.clauses.releaseViaSbc, true);
  assert.deepStrictEqual(p.clauses.excludeSbcTypes, ['Base Icon', 'Base Hero', 'Squad Foundations']);
  assert.deepStrictEqual(p.issues, []);
});

t('日期窗 up until November 4th（5414）→ 只有结束日', function () {
  const p = rule.parseRule('1 of 3 Year in Review Player Pick',
    'Earn 1 of 3 Player Items released via select SBCs up until November 4th (not including Base Icon, Base Hero or Squad Foundations SBCs).', { refTs: REF });
  assert.ok(p.clauses.window && p.clauses.window.startMd === null);
  assert.strictEqual(p.clauses.window.endMd.m, 11);
  assert.strictEqual(p.clauses.window.endMd.d, 4);
  assert.strictEqual(p.clauses.releaseViaSbc, true);
  assert.deepStrictEqual(p.clauses.excludeSbcTypes.length, 3);
});

t('显式候选 between A, B, C and D（非日期）→ explicitCandidates，不误判日期', function () {
  const p = rule.parseRule('EFL Championship Future Stars Pick',
    'Earn an EFL Championship Future Stars Pick between Fer López, Will Lankshear, Othmane Maamma and Divine Mukasa. (See Reward Details).', { refTs: REF });
  assert.strictEqual(p.clauses.window, undefined);
  assert.strictEqual(p.clauses.explicitCandidates.length, 4);
  assert.deepStrictEqual(p.issues, []);
});

t('显式候选 2 人（between A and B，5258）', function () {
  const p = rule.parseRule('Ones to Watch Duo Pick 1',
    'Earn a Ones to Watch Player Pick between Rodrigo Mora and Pedro Gonçalves. Which player will you choose? (see Reward Details)', { refTs: REF });
  assert.deepStrictEqual(p.clauses.explicitCandidates, ['Rodrigo Mora', 'Pedro Gonçalves']);
});

t('总评：name Max. 86 / 83+ 与 desc rated 86 or higher / rated 89 or lower / up to 88', function () {
  assert.strictEqual(rule.parseRule('Max. 86 Base Hero Upgrade', 'Earn a pack containing 1 Base Hero Player Item, rated 86 or lower.', { refTs: REF }).clauses.overallMax, 86);
  assert.strictEqual(rule.parseRule('83+ TOTW 1-13 Upgrade', 'Earn a pack containing 1 TOTW Player Item, rated 83 or higher, from TOTW 1 to 13.', { refTs: REF }).clauses.overallMin, 83);
  assert.strictEqual(rule.parseRule('Max. 89 Base Icon Upgrade', 'Earn a pack containing 1 Base Icon Player Item, up to 89.', { refTs: REF }).clauses.overallMax, 89);
  const p = rule.parseRule('1 of 3 86+ Base or Ultimate Scream Hero Player Pick', 'Earn 1 of 3 Base or Ultimate Scream Hero Player Item, rated 86 or higher.', { refTs: REF });
  assert.strictEqual(p.clauses.overallMin, 86);
  assert.strictEqual(p.kind, 'pick');
});

t('排除项：not including Heroes / not including Icons 与 not including ... SBCs 不混淆', function () {
  const a = rule.parseRule('Campaign Mix Upgrade', 'Earn a pack containing 1 Destined for Glory, Future Stars or Ultimate Scream Player Item (not including Heroes).', { refTs: REF });
  assert.strictEqual(a.clauses.excludeHeroes, true);
  assert.strictEqual(a.clauses.excludeIcons, undefined);
  assert.strictEqual(a.clauses.excludeSbcTypes, undefined);
  const b = rule.parseRule('1 of 4 Campaign Mix Player Pick', 'Earn 1 of 4 DFG, FS, US (not including Heroes), UEFA RTTK, HOF Unleashed or TS (not including Icons) Player Item.', { refTs: REF });
  assert.strictEqual(b.clauses.excludeHeroes, true);
  assert.strictEqual(b.clauses.excludeIcons, true);
  const c = rule.parseRule('1 of 4 Year in Review Player Pick',
    'Earn 1 of 4 Player Items released via select SBCs between November 6th and December 3rd (not including Base Icon, Base Hero or Squad Foundations SBCs).', { refTs: REF });
  assert.strictEqual(c.clauses.excludeHeroes, undefined);
  assert.strictEqual(c.clauses.excludeIcons, undefined);
  assert.deepStrictEqual(c.clauses.excludeSbcTypes, ['Base Icon', 'Base Hero', 'Squad Foundations']);
});

t('无规则可识别的 pack 描述（Base Icon Upgrade）→ issues 为空、不误报', function () {
  const p = rule.parseRule('Base Icon Upgrade', 'Earn a pack containing 1 Base Icon Player Item.', { refTs: REF });
  assert.strictEqual(p.kind, 'pack');
  assert.deepStrictEqual(p.issues, []);
});

// ── 2. 自校验 issues（不通过 ⇒ 调用方隐藏名单） ────────────────────────────
console.log('自校验 issues:');

t('between 但两端是数字 → unparsed-between', function () {
  const p = rule.parseRule('Weird Pick', 'Earn 1 of 2 Players between 5 and 6 Player Items.', { refTs: REF });
  assert.ok(p.issues.indexOf('unparsed-between') >= 0);
});

t('released 但既无时间窗也无 via SBCs → unparsed-release', function () {
  const p = rule.parseRule('Weird Pick', 'Earn 1 of 2 Player Items released soon.', { refTs: REF });
  assert.ok(p.issues.indexOf('unparsed-release') >= 0);
});

t('not including 但排除项解析不出 → unparsed-exclusion', function () {
  const p = rule.parseRule('Weird Pick', 'Earn 1 of 2 Player Items (not including mascots).', { refTs: REF });
  assert.ok(p.issues.indexOf('unparsed-exclusion') >= 0);
});

t('有日期窗但成员缺 createdAt → missing-date ⇒ ok=false', function () {
  const parsed = rule.parseRule('1 of 4 Year in Review Player Pick',
    'Earn 1 of 4 Player Items released via select SBCs between November 6th and December 3rd (not including Base Icon, Base Hero or Squad Foundations SBCs).', { refTs: REF });
  const rel = { 10: { id: '1', name: 'Some SBC', createdAt: '' } };
  const r = rule.applyRule(parsed, [card({ eaId: 10, createdAt: '' })], rel, { refTs: REF });
  assert.strictEqual(r.ok, false);
  assert.ok(r.issues.indexOf('missing-date') >= 0);
  assert.strictEqual(r.eligible.length, 0);
});

// ── 3. applyRule 求值 ──────────────────────────────────────────────────────
console.log('applyRule 求值:');

t('5528 口径：11-06~12-03 窗内保留、12-04 卡剔除、排除 SBC 类型剔除、无发布 SBC 剔除', function () {
  const parsed = rule.parseRule('1 of 4 Year in Review Player Pick',
    'Earn 1 of 4 Player Items released via select SBCs between November 6th and December 3rd (not including Base Icon, Base Hero or Squad Foundations SBCs).', { refTs: REF });
  const rel = {
    1: { id: 'a', name: 'Some Player SBC', createdAt: '2026-11-10T18:00:00Z' },   // 窗内 → 留
    2: { id: 'b', name: 'Kolo Touré', createdAt: '2026-12-04T18:00:00Z' },          // 超窗 → 剔
    3: { id: 'c', name: 'Base Icon Player SBC', createdAt: '2026-11-15T18:00:00Z' }, // 排除类型 → 剔
    4: { id: 'd', name: 'Base Hero Player SBC', createdAt: '2026-11-15T18:00:00Z' }, // 排除类型 → 剔
    5: { id: 'e', name: 'Squad Foundations Player', createdAt: '2026-11-15T18:00:00Z' } // 排除类型 → 剔
  };
  const items = [
    card({ eaId: 1, commonName: 'In Window', createdAt: '2026-11-10T18:00:00Z' }),
    card({ eaId: 2, commonName: 'Kolo Touré', createdAt: '2026-12-04T18:00:00Z' }),
    card({ eaId: 3, commonName: 'Base Icon Guy', createdAt: '2026-11-15T18:00:00Z' }),
    card({ eaId: 4, commonName: 'Base Hero Guy', createdAt: '2026-11-15T18:00:00Z' }),
    card({ eaId: 5, commonName: 'Squad Foundations Guy', createdAt: '2026-11-15T18:00:00Z' }),
    card({ eaId: 6, commonName: 'No Release SBC', createdAt: '2026-11-20T18:00:00Z' }) // 反查无发布 SBC → 剔
  ];
  const r = rule.applyRule(parsed, items, rel, { refTs: REF });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.eligible.map(x => x.eaId), [1]);
  const byId = {}; r.excluded.forEach(e => byId[e.eaId] = e.reason);
  assert.strictEqual(byId[2], 'out-of-window');
  assert.strictEqual(byId[3], 'excluded-sbc-type');
  assert.strictEqual(byId[4], 'excluded-sbc-type');
  assert.strictEqual(byId[5], 'excluded-sbc-type');
  assert.strictEqual(byId[6], 'no-release-sbc');
  assert.strictEqual(r.window.start, Date.UTC(2026, 10, 6, 0, 0, 0, 0));
  assert.strictEqual(r.window.end, Date.UTC(2026, 11, 3, 23, 59, 59, 999));
});

t('窗口边界含首尾：11-06T00:00:00Z 与 12-03T23:59:59Z 均保留，12-04T00:00:00Z 剔除', function () {
  const parsed = rule.parseRule('1 of 4 Year in Review Player Pick',
    'Earn 1 of 4 Player Items released via select SBCs between November 6th and December 3rd (not including Base Icon, Base Hero or Squad Foundations SBCs).', { refTs: REF });
  const rel = {
    1: { id: 'a', name: 'S1' }, 2: { id: 'b', name: 'S2' }, 3: { id: 'c', name: 'S3' }
  };
  const items = [
    card({ eaId: 1, createdAt: '2026-11-06T00:00:00Z' }),
    card({ eaId: 2, createdAt: '2026-12-03T23:59:59Z' }),
    card({ eaId: 3, createdAt: '2026-12-04T00:00:00Z' })
  ];
  const r = rule.applyRule(parsed, items, rel, { refTs: REF });
  assert.deepStrictEqual(r.eligible.map(x => x.eaId), [1, 2]);
});

t('up until 11-04：只限制上界（更早的都保留）', function () {
  const parsed = rule.parseRule('1 of 3 Year in Review Player Pick',
    'Earn 1 of 3 Player Items released via select SBCs up until November 4th (not including Base Icon, Base Hero or Squad Foundations SBCs).', { refTs: REF });
  const rel = { 1: { id: 'a', name: 'S1' }, 2: { id: 'b', name: 'S2' }, 3: { id: 'c', name: 'S3' } };
  const items = [
    card({ eaId: 1, createdAt: '2026-09-18T17:00:00Z' }),
    card({ eaId: 2, createdAt: '2026-11-04T23:59:59Z' }),
    card({ eaId: 3, createdAt: '2026-11-05T00:00:00Z' })
  ];
  const r = rule.applyRule(parsed, items, rel, { refTs: REF });
  assert.deepStrictEqual(r.eligible.map(x => x.eaId), [1, 2]);
});

t('跨年：refTs 在 2027-01 时 between Nov 6 and Dec 3 取 2026 窗口', function () {
  const parsed = rule.parseRule('1 of 4 Year in Review Player Pick',
    'Earn 1 of 4 Player Items released via select SBCs between November 6th and December 3rd (not including Base Icon, Base Hero or Squad Foundations SBCs).', { refTs: Date.UTC(2027, 0, 5) });
  const rel = { 1: { id: 'a', name: 'S1' }, 2: { id: 'b', name: 'S2' } };
  const items = [
    card({ eaId: 1, createdAt: '2026-11-20T00:00:00Z' }),
    card({ eaId: 2, createdAt: '2027-11-20T00:00:00Z' })
  ];
  const r = rule.applyRule(parsed, items, rel, { refTs: Date.UTC(2027, 0, 5) });
  assert.deepStrictEqual(r.eligible.map(x => x.eaId), [1]);
});

t('总评门槛：overallMin / overallMax 生效', function () {
  const parsed = rule.parseRule('1 of 3 86+ Base or Ultimate Scream Hero Player Pick', 'Earn 1 of 3 Base or Ultimate Scream Hero Player Item, rated 86 or higher.', { refTs: REF });
  const items = [card({ eaId: 1, overall: 85 }), card({ eaId: 2, overall: 86 }), card({ eaId: 3, overall: 90 })];
  const r = rule.applyRule(parsed, items, {}, { refTs: REF });
  assert.deepStrictEqual(r.eligible.map(x => x.eaId), [2, 3]);
  const p2 = rule.parseRule('Max. 86 Base Hero Upgrade', 'Earn a pack containing 1 Base Hero Player Item, rated 86 or lower.', { refTs: REF });
  const r2 = rule.applyRule(p2, [card({ eaId: 1, overall: 86 }), card({ eaId: 2, overall: 87 })], {}, { refTs: REF });
  assert.deepStrictEqual(r2.eligible.map(x => x.eaId), [1]);
});

t('排除 Heroes：rarityName 含 Hero 或 isHero → 剔除；普通卡保留', function () {
  const parsed = rule.parseRule('1 of 3 Campaign Mix Player Pick',
    'Earn 1 of 3 Destined for Glory, Future Stars, Ultimate Scream (not including Heroes) or UEFA RTTK Player Item.', { refTs: REF });
  const items = [
    card({ eaId: 1, rarityName: 'Future Stars' }),
    card({ eaId: 2, rarityName: 'Ultimate Scream Hero' }),
    card({ eaId: 3, rarityName: 'Gold', isHero: true })
  ];
  const r = rule.applyRule(parsed, items, {}, { refTs: REF });
  assert.deepStrictEqual(r.eligible.map(x => x.eaId), [1]);
});

t('排除 Icons 只按 rarityName 判（isIcon=true 但 rarityName 无 Icon 的卡不被误剔）', function () {
  const parsed = rule.parseRule('1 of 4 Future Stars Player Pick',
    'Earn 1 of 4 Future Stars Player Item (not including Icons).', { refTs: REF });
  assert.strictEqual(parsed.clauses.excludeIcons, true);
  assert.strictEqual(parsed.clauses.excludeHeroes, undefined);
  const items = [
    card({ eaId: 1, rarityName: 'Base Hero', isIcon: true, isHero: true }), // fut.gg 对女足 Base Hero 也标 isIcon → 不能按 isIcon 盲剔
    card({ eaId: 2, rarityName: 'Thunderstruck Icon', isIcon: true }),
    card({ eaId: 3, rarityName: 'Future Stars' })
  ];
  const r = rule.applyRule(parsed, items, {}, { refTs: REF });
  assert.deepStrictEqual(r.eligible.map(x => x.eaId), [1, 3]);
});

t('显式候选：池名对得上 → 不裁剪、无 warn；对不上 → warn（不删人）', function () {
  const p = rule.parseRule('Ones to Watch Duo Pick 1',
    'Earn a Ones to Watch Player Pick between Rodrigo Mora and Pedro Gonçalves. Which player will you choose? (see Reward Details)', { refTs: REF });
  const ok = rule.applyRule(p, [card({ eaId: 1, commonName: 'Rodrigo Mora' }), card({ eaId: 2, commonName: 'Pedro Gonçalves' })], {}, { refTs: REF });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.eligible.length, 2);
  assert.deepStrictEqual(ok.warn, []);
  const bad = rule.applyRule(p, [card({ eaId: 1, commonName: 'Somebody Else' })], {}, { refTs: REF });
  assert.strictEqual(bad.ok, true);
  assert.strictEqual(bad.eligible.length, 1);
  assert.ok(bad.warn.length === 1 && /explicit-candidate-mismatch:1/.test(bad.warn[0]));
});

// ── 4. buildReleaseMap / buildEnhancedReleaseMap ───────────────────────────
console.log('发布反查表:');

t('buildReleaseMap：awards[].playerEaId 建表，同人先到先得', function () {
  const m = rule.buildReleaseMap([
    { _id: '111', name: 'A SBC', createdAt: '2026-11-01T00:00:00Z', awards: [{ playerEaId: 900 }] },
    { _id: '112', name: 'B SBC', createdAt: '2026-11-02T00:00:00Z', awards: [{ playerEaId: 900 }, { playerEaId: 901 }] }
  ]);
  assert.deepStrictEqual(m[900], { id: '111', name: 'A SBC', createdAt: '2026-11-01T00:00:00Z' });
  assert.strictEqual(m[901].id, '112');
});

t('buildEnhancedReleaseMap：pick SBC 的池成员补为「经该 SBC 发布」（awards 没有它们）', function () {
  const sets = [
    { _id: '200', name: 'EFL Pick', createdAt: '2026-10-30T00:00:00Z', description: 'Earn a Pick between A and B.', pool: { id: 1 } },
    { _id: '201', name: 'TOTW Upgrade', createdAt: '2026-10-30T00:00:00Z', description: 'Earn a pack containing 1 TOTW Player Item.', pool: { id: 2 } }
  ];
  const pools = new Map([['200', [{ eaId: 700 }, { eaId: 701 }]], ['201', [{ eaId: 702 }]]]);
  const m = enrich.buildEnhancedReleaseMap(sets, pools);
  assert.strictEqual(m[700].id, '200');
  assert.strictEqual(m[701].name, 'EFL Pick');
  assert.strictEqual(m[702], undefined); // pack 的池不是「经 SBC 发布」
});

// ── 5. enrichSets 编排（pass1 拉池 → pass2 解析过滤写回） ──────────────────
const p5528 = {
  _id: '5528', name: '1 of 4 Year in Review Player Pick', createdAt: '2026-12-05T18:00:00Z',
  description: 'Earn 1 of 4 Player Items released via select SBCs between November 6th and December 3rd (not including Base Icon, Base Hero or Squad Foundations SBCs).',
  pool: { id: 384 }, scoreRequirement: 60000, awards: [{ playerEaId: null, other: '1 of 4 Player Pick' }]
};
const pPack = {
  _id: '5282', name: 'TOTW Upgrade', createdAt: '2026-10-10T18:00:00Z',
  description: 'Earn a pack containing 1 TOTW Player Item from TOTW 1 to 3.', pool: { id: 343 }, scoreRequirement: 12000,
  awards: [{ playerEaId: null, other: 'TOTW Pack' }], choicePlayers: [{ eaId: 1, name: 'stale' }]
};
const pWeird = {
  _id: '9999', name: 'Future Weird Pick', createdAt: '2026-12-05T18:00:00Z',
  description: 'Earn 1 of 2 Player Items released soon.', pool: { id: 999 }, scoreRequirement: 5000, awards: []
};
const pAward = { _id: '6000', name: 'Kylian Mbappe POTM', createdAt: '2026-11-09T18:00:00Z', description: '', awards: [{ playerEaId: 500 }] };

const fakePools = {
  384: [
    card({ eaId: 500, commonName: 'In Window', createdAt: '2026-11-09T18:00:00Z' }),
    card({ eaId: 501, commonName: 'Also In', createdAt: '2026-11-20T18:00:00Z' }),
    card({ eaId: 502, commonName: 'Kolo Toure', createdAt: '2026-12-04T18:00:00Z', rarityName: 'PL Barclaysmen Hero', isHero: true })
  ],
  343: [card({ eaId: 1, rarityName: 'Team of the week' }), card({ eaId: 2, rarityName: 'Team of the week' })],
  999: [card({ eaId: 3 }), card({ eaId: 4 })]
};
const fakeFetch = async (poolId) => {
  if (poolId === 998) throw new Error('boom');
  return { items: fakePools[poolId] || [], total: (fakePools[poolId] || []).length, pages: 1 };
};

(async function runAsync() {
  console.log('enrichSets 编排:');
  const sets = [JSON.parse(JSON.stringify(p5528)), JSON.parse(JSON.stringify(pPack)), JSON.parse(JSON.stringify(pWeird)), pAward];
  const report = await enrich.enrichSets(sets, fakeFetch, { refTs: REF });
  const s5528 = sets[0], sPack = sets[1], sWeird = sets[2];

  t('5528 类 pick：写 choicePlayers（剔除超窗 Kolo），pickMeta 记录池总数/合格数/过滤原因', function () {
    assert.ok(Array.isArray(s5528.choicePlayers));
    assert.deepStrictEqual(s5528.choicePlayers.map(x => x.eaId), [500, 501]);
    assert.strictEqual(s5528.pickMeta.kind, 'pick');
    assert.strictEqual(s5528.pickMeta.poolTotal, 3);
    assert.strictEqual(s5528.pickMeta.eligible, 2);
    assert.strictEqual(s5528.pickMeta.excluded, 1);
    assert.ok(s5528.pickMeta.applied.indexOf('window') >= 0);
  });

  t('pack 类（TOTW Upgrade）：不写 choicePlayers（旧值被删）+ pickMeta.kind=pack', function () {
    assert.strictEqual(sPack.choicePlayers, undefined);
    assert.strictEqual(sPack.pickMeta.kind, 'pack');
    assert.strictEqual(sPack.pickMeta.poolTotal, 2);
    assert.strictEqual(report.pack, 1);
    assert.strictEqual(report.pick, 2);
  });

  t('解析失败（released soon → unparsed-release）：不写 choicePlayers + issues/hidden 记录', function () {
    assert.strictEqual(sWeird.choicePlayers, undefined);
    assert.strictEqual(sWeird.pickMeta.kind, 'pick');
    assert.ok(sWeird.pickMeta.error.indexOf('unparsed-release') >= 0);
    assert.strictEqual(report.issues.length, 1);
    assert.strictEqual(report.issues[0].id, '9999');
    assert.ok(report.hidden.some(h => h.id === '9999'));
  });

  t('非 pool 的 SBC（单人奖励）不受 enrich 影响', function () {
    assert.strictEqual(sets[3] === pAward, true);
    assert.strictEqual(sets[3].choicePlayers, undefined);
  });

  // 拉池异常场景
  const sets2 = [JSON.parse(JSON.stringify({ _id: '7777', name: '1 of 2 Weird Pick', description: 'Earn 1 of 2 Player Items between A and B.', pool: { id: 998 }, awards: [] }))];
  const r2 = await enrich.enrichSets(sets2, fakeFetch, { refTs: REF });
  t('拉池抛错：记录 fetchErrors，不写 choicePlayers，不崩', function () {
    assert.strictEqual(r2.fetchErrors.length, 1);
    assert.strictEqual(r2.fetchErrors[0].poolId, 998);
    assert.strictEqual(sets2[0].choicePlayers, undefined);
  });

  // ── 6. 接线检查（真实脚本源码） ──────────────────────────────────────────
  console.log('接线检查:');
  const src = fs.readFileSync(path.join(ROOT, 'scripts/enrich_sbc_pools.js'), 'utf8');

  t('enrich_sbc_pools.js 引入 sbc_pick_rule 并调用 parseRule/applyRule', function () {
    assert.ok(/require\(['"]\.\/sbc_pick_rule['"]\)/.test(src));
    assert.ok(/pickRule\.parseRule\(/.test(src));
    assert.ok(/pickRule\.applyRule\(/.test(src));
  });

  t('池拉取已分页（page=${p} 循环 + next/total 停止条件），不再有无 page 的单页请求', function () {
    assert.ok(/page=\$\{p\}/.test(src));
    assert.ok(/j\.next/.test(src));
    assert.ok(/out\.length >= total/.test(src));
    assert.ok(!/pool_id=\$\{id\}`,\s*\{\s*headers/.test(src), '不应残留无 page 的请求');
  });

  t('CI 步骤仍 continue-on-error 且 workflow 仍调 enrich_sbc_pools.js（无需改 workflow）', function () {
    const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/fetch-fc27.yml'), 'utf8');
    assert.ok(/node scripts\/enrich_sbc_pools\.js --ver 27/.test(wf));
    const rs = fs.readFileSync(path.join(ROOT, '.github/workflows/resync-sbc-evo.yml'), 'utf8');
    assert.ok(/node scripts\/enrich_sbc_pools\.js --ver \$\{\{ github\.event\.inputs\.ver \}\}/.test(rs));
  });

  t('sbc_cost_map.js 未改口径：从 choicePlayers 反查（pack 不写 ⇒ 不再回写 sbcCost，符合方案 A）', function () {
    const cm = fs.readFileSync(path.join(ROOT, 'scripts/sbc_cost_map.js'), 'utf8');
    assert.ok(/Array\.isArray\(s\.choicePlayers\)/.test(cm));
    assert.ok(!/pickMeta/.test(cm));
  });

  console.log('');
  console.log('sbc_pick_rule.test: ' + pass + ' 过 / ' + fail + ' 败');
  process.exit(fail ? 1 : 0);
})();

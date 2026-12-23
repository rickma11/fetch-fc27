// 赛事倒计时数据层测试（纯逻辑，不联网、不上云）
//   node test/live_events.test.js
'use strict';

const G = require('../scripts/gen_live_events.js');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.error('  ✗ ' + name); }
}
function eq(a, b, name) { ok(a === b, name + ' (got ' + JSON.stringify(a) + ')'); }
function throws(fn, name) {
  try { fn(); ok(false, name); }
  catch (e) { ok(true, name); }
}

const NOW = '2026-12-14T06:30:00Z';   // 北京 14:30
// 必须用运行时拼接：源码里的日期字面量会被工具链规范化成合法日期，测不到脏数据分支。
const BAD_DATE = '2026-08-' + '48' + 'T06:30:00Z';

function ev(id, start, end, refresh, extra) {
  return Object.assign({
    eaId: id,
    slug: id + '-event',
    name: 'Event ' + id,
    description: 'desc ' + id,
    tabEaId: 19, tabName: 'Live Events',
    competitionType: 'TOURNAMENT',
    gameLength: 5, matchMode: 'ONLINE', playerGroup: 'SOLO_ONLY',
    tags: ['4 Rounds', 'Classic Match', 'Tournament'],
    rounds: 4, attempts: 15,
    preVisibilityTime: '2026-12-07T18:00:00Z',
    postVisibilityTime: '2026-12-18T18:00:00Z',
    startTime: start, endTime: end, attemptRefreshTime: refresh
  }, extra || {});
}

const RAW = {
  data: [
    ev(484, '2026-12-11T18:00:00Z', '2026-12-18T17:30:00Z', '2026-12-14T18:00:00Z'),
    ev(485, '2026-12-15T00:00:00Z', '2026-12-22T23:59:59Z', null),
    ev(486, '2026-12-18T18:00:00Z', '2026-12-25T17:30:00Z', '2026-12-21T18:00:00Z'),
    ev(400, '2026-12-01T18:00:00Z', '2026-12-05T17:30:00Z', null),          // 已结束
    ev(401, '2026-09-11T17:00:00Z', BAD_DATE, null),          // 48 日脏日期（实测 fut.gg 坑）
    ev(999, '2026-12-16T18:00:00Z', '2026-12-20T17:30:00Z', null)           // 无中文
  ]
};
// labels 必须有足够条数才过 guard（真实约 6472 条）。
const LABELS = { version: 'test', labels: {} };
for (let i = 0; i < 1100; i++) LABELS.labels['dummy.' + i] = ['x', 'x'];
LABELS.labels['liveEvent.484'] = ['Festive Knockout Tournament', '节日淘汰锦标赛'];
LABELS.labels['liveEventDescription.484'] = ['Celebrate the season', '在球场上欢庆赛季'];
LABELS.labels['liveEventTab.19'] = ['Live Events', '实时赛事'];

const OUT = G.normalizeEvents(RAW, LABELS, 27, Date.parse(NOW), 'snapshot');

console.log('\n== gen_live_events 数据层 ==');
eq(G.apiUrl(27), 'https://www.fut.gg/api/fut/live-events/27/', 'events 接口地址');
eq(G.labelsUrl(27), 'https://www.fut.gg/api/localization/27/labels/zh-cn/', 'labels 接口地址');
ok(G.validTime(BAD_DATE) === '', '非法日期 48 日被判无效');
ok(G.validTime('2026-12-18T17:30:00Z').endsWith('.000Z'), '合法日期被规整为 ISO');

console.log('\n== normalizeEvents ==');
eq(OUT.ver, 27, 'ver 透传');
eq(OUT.count, 4, '有效条数=4（过滤已结束 + 脏日期）');
eq(OUT.source, 'snapshot', 'source 透传');
eq(OUT.dayResetUtc, '18:00', '日切锚点 UTC 18:00');
ok(!OUT.events.some(e => e.eaId === 400), '已结束事件被过滤');
ok(!OUT.events.some(e => e.eaId === 401), '脏日期事件被过滤');
eq(OUT.events.find(e => e.eaId === 484).name, '节日淘汰锦标赛', '活动中文名走 labels');
eq(OUT.events.find(e => e.eaId === 484).desc, '在球场上欢庆赛季', '活动描述中文走 labels');
eq(OUT.events.find(e => e.eaId === 484).tab, '实时活动', '标签恒为实时活动（活动口径统一）');
eq(OUT.events.find(e => e.eaId === 999).name, 'Event 999', '中文缺失回落英文');
eq(OUT.events.find(e => e.eaId === 485).refreshTime, null, 'null 刷新时间原样保留');
ok(OUT.events.find(e => e.eaId === 484).refreshTime.endsWith('18:00:00.000Z'), '非空刷新时间保留');
eq(OUT.events.find(e => e.eaId === 484).matchModeText, '在线', '比赛模式中文');
eq(OUT.events.find(e => e.eaId === 484).playerGroupText, '单人', '球员范围中文');
eq(OUT.events.find(e => e.eaId === 484).gameLengthText, '5 分钟', '半场时长中文');
ok(OUT.events.every(e => e.kind === 'live'), 'API 条目全部标 live');
ok(OUT.events[0].startTime <= OUT.events[1].startTime, '按 startTime 升序');
ok(Array.isArray(OUT.events[0].tags) && OUT.events[0].tags.length === 3, 'tags 保留');

console.log('\n== 短名 / 标签分离 / 标签中文（2026-12-14 迭代）==');
const L2 = { labels: Object.assign({}, LABELS.labels) };
L2.labels['liveEvent.476'] = ['Premier League Barclaysmen', '英超 Barclaysmen'];
L2.labels['liveEventTab.21'] = ['Premier League Barclaysmen', '英超 Barclaysmen'];  // 官方坑：与活动名相同
L2.labels['liveEvent.485'] = ['FC Pro Open Cup 2', 'FC Pro Open Cup 2'];
L2.labels['liveEventTab.13'] = ['FC Pro', 'FC Pro'];
L2.labels['liveEvent.484'] = ['Festive Knockout Tournament', '节日淘汰锦标赛'];
const RAW2 = { data: [
  ev(476, '2026-12-03T08:00:00Z', '2027-01-14T07:30:00Z', null,
     { name: 'Premier League Barclaysmen', tabEaId: 21, tabName: 'Premier League Barclaysmen', tags: ['Classic Match', 'Competitive', 'Seasonal'] }),
  ev(485, '2026-12-15T00:00:00Z', '2026-12-22T23:59:59Z', null,
     { name: 'FC Pro Open Cup 2', tabEaId: 13, tabName: 'FC Pro', tags: ['9 Half Length', 'Precision Shooting', 'Solo'] }),
  ev(484, '2026-12-11T18:00:00Z', '2026-12-18T17:30:00Z', '2026-12-14T18:00:00Z'),
  ev(486, '2026-12-18T18:00:00Z', '2026-12-25T17:30:00Z', '2026-12-21T18:00:00Z'),
  ev(999, '2026-12-19T18:00:00Z', '2026-12-26T17:30:00Z', null)
] };
const OUT2 = G.normalizeEvents(RAW2, L2, 27, Date.parse(NOW), 'snapshot');
const e476 = OUT2.events.find(e => e.eaId === 476);
const e485 = OUT2.events.find(e => e.eaId === 485);
eq(e476.name, '英超 Barclaysmen', '476 活动名照官方中文');
eq(e476.tab, '实时活动', '476 标签恒为实时活动（与名字区分开）');
eq(e476.shortName, '英超 Barclaysmen', '476 页签名==活动名 ⇒ 短名回落活动名');
eq(e485.tab, '实时活动', '485 标签也是实时活动（页签名不再当标签）');
eq(e485.shortName, 'FC Pro', '485 短名取专属页签名 FC Pro');
eq(e485.name, 'FC Pro Open Cup 2', '485 完整名仍保留给详情页');
eq(OUT2.events.find(e => e.eaId === 484).shortName, '节日淘汰锦标赛', '通用页签名 ⇒ 短名=活动名');
eq(e485.tagsZh.join('、'), '9 分钟半场、精准射门、单人', 'tag 中文映射');
eq(e485.tagText, '9 分钟半场、精准射门、单人', 'tagText 可直接展示');
eq(e476.tagText, '经典比赛、竞技、赛季限定', '476 tag 中文映射');
ok(e485.tags[0] === '9 Half Length', '原始英文 tags 仍保留');
const COMBINED_OUT = G.normalizeEvents({ data: [
  ev(777, '2026-12-15T18:00:00Z', '2026-12-22T17:30:00Z', null, { matchMode: 'COMBINED' }),
  ev(778, '2026-12-16T18:00:00Z', '2026-12-23T17:30:00Z', null),
  ev(779, '2026-12-17T18:00:00Z', '2026-12-24T17:30:00Z', null),
  ev(780, '2026-12-18T18:00:00Z', '2026-12-25T17:30:00Z', null),
  ev(781, '2026-12-19T18:00:00Z', '2026-12-26T17:30:00Z', null)
] }, LABELS, 27, Date.parse(NOW), 'snapshot');
eq(COMBINED_OUT.events.find(e => e.eaId === 777).matchModeText, '组合', '比赛 COMBINED → 组合');

console.log('\n== 固定周程 ==');
eq(G.FIXED.length, 4, '只保留 4 条游戏模式（含冠军决赛开始）');
eq(G.FIXED[0].key, 'champFinal', '冠军决赛结束');
eq(G.FIXED[1].key, 'champFinalStart', '冠军决赛开始');
eq(G.FIXED[1].utcDow, 5, '冠军决赛开始 = UTC 周五');
eq(G.FIXED[1].utcHour, 19, '冠军决赛开始 = UTC 19:00（北京周六 03:00）');
eq(G.FIXED[2].key, 'rivalsReward', 'Rivals 奖励');
eq(G.FIXED[3].key, 'squadBattlesReward', 'Squad Battles 奖励');
eq(G.FIXED.filter(f => f.utcHour === 8).length, 3, '其余 3 条 UTC 锚点 08:00（北京 16:00）');
ok(G.FIXED.every(f => f.key.indexOf('reset') < 0), '不含重置/内容更新类');

console.log('\n== 守卫 ==');
throws(function () { G.normalizeEvents({ data: RAW.data.slice(0, 1) }, LABELS, 27, Date.parse(NOW), 'x'); }, '有效赛事低于下限拒绝发布');
throws(function () { G.normalizeEvents(RAW, { labels: { a: 'b' } }, 27, Date.parse(NOW), 'x'); }, 'labels 条数不足拒绝发布');
throws(function () { G.normalizeEvents({}, LABELS, 27, Date.parse(NOW), 'x'); }, '缺 data 数组拒绝发布');

console.log('\n== hash 幂等 ==');
const h1 = G.contentHash(OUT);
const h2 = G.contentHash(Object.assign({}, OUT, { fetchedAt: '2027-01-01T00:00:00Z', source: 'other' }));
eq(h1, h2, 'hash 忽略 fetchedAt / source');
const h3 = G.contentHash(Object.assign({}, OUT, { events: OUT.events.slice(1) }));
ok(h1 !== h3, 'hash 对事件内容敏感');
eq(h1.length, 32, 'hash 为 md5');

console.log('\n== 首页两卡 ==');
const cards = G.pickHomeCards(OUT.events, Date.parse(NOW));
eq(cards.nextStart && cards.nextStart.eaId, 485, '即将上线=485（startTime 最小）');
eq(cards.nextEnd && cards.nextEnd.eaId, 484, '即将结束=484（endTime 最小）');
const later = G.pickHomeCards(OUT.events, Date.parse('2026-12-15T00:01:00Z'));
eq(later.nextStart && later.nextStart.eaId, 999, '归零后自动滚动到下一个最近 999');
eq(later.nextEnd && later.nextEnd.eaId, 484, '滚动后即将结束仍为 484');
const noMore = G.pickHomeCards(OUT.events, Date.parse('2027-01-01T00:00:00Z'));
eq(noMore.nextStart, null, '全部开始后无「即将上线」');
eq(noMore.nextEnd, null, '全部结束后无「即将结束」');

console.log('\n== 固定周程展开（未来 7×24h）==');
const fixed = G.expandFixed(OUT.fixed, Date.parse(NOW), 168);
eq(fixed.length, 4, '7 天内 4 条各 1 次');
ok(fixed.every(x => x.kind === 'fixed'), '标 fixed');
ok(fixed.every((x, i) => i === 0 || fixed[i - 1].time <= x.time), '按时间升序');
ok(fixed.some(x => x.name === '冠军决赛开始'), '冠军决赛开始实例在窗口内');
ok(fixed.every(x => Date.parse(x.time) >= Date.parse(NOW)), '不早于 now');
const narrow = G.expandFixed(OUT.fixed, Date.parse(NOW), 24);
ok(narrow.length <= fixed.length, '窗口缩小实例不增多');

console.log('\n== 结果 ==');
console.log((fail === 0 ? '✅' : '❌') + ' ' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);

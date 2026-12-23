// 纯函数回归测试：gen_evolab_static.js 全量分层切片与增量 hash（2a）。
// require 不触发云端调用（main 有 require.main 守卫），可安全在 node 下单测。
// 用法：node scripts/evolab_static_test.js
const assert = require('assert');
const crypto = require('crypto');
const G = require('./gen_evolab_static.js');

const HI_N = 3761, LO_N = 17448, MIN_OVR = G.MIN_OVR;
const STAMP = '2026-12-23T00:00:00.000Z';

// 造 27 列行（与端上 engine.js 列序一致，含 34 项子属性 + 六维），人均 ~296B
function makeRow(eaId, ovr) {
  const attrs = [];
  for (let i = 0; i < 34; i++) attrs.push(50 + (i % 30));
  return [eaId, 'Player ' + eaId, '', ovr, 0, [], 'Gold', [], [], [], [], 3, 3, 1, 0, 0, 0, '', -1, -1, -1, -1, 180, '', 'Right', attrs, [70, 70, 70, 70, 70, 70]];
}

const rows = [];
for (let i = 0; i < HI_N; i++) rows.push(makeRow(100000 + i, 75 + (i % 21)));
for (let i = 0; i < LO_N; i++) rows.push(makeRow(200000 + i, 40 + (i % 35)));

let pass = 0;
function ok(name, cond) { assert.ok(cond, name); pass++; console.log('  ✅ ' + name); }

console.log('== splitTiers ==');
const split = G.splitTiers(rows, MIN_OVR);
ok('hi/lo 人数正确', split.hiRows.length === HI_N && split.loRows.length === LO_N);
ok('hi 全部 >= MIN_OVR', split.hiRows.every(r => r[G.P_OVR] >= MIN_OVR));
ok('lo 全部 < MIN_OVR', split.loRows.every(r => r[G.P_OVR] < MIN_OVR));
ok('lo 按 eaId 升序', split.loRows.every((r, i) => i === 0 || r[G.P_EA] > split.loRows[i - 1][G.P_EA]));

console.log('== sliceLoShards ==');
const sliced = G.sliceLoShards(split.loRows, G.LO_SHARD_BYTES);
ok('每片 ≤ 0.9MB', sliced.shards.every(s => s.bytes <= G.LO_SHARD_BYTES));
ok('切片覆盖全部 lo 行', sliced.shards.reduce((a, s) => a + s.rows.length, 0) === LO_N);
ok('bounds 与每片首行 eaId 一致且严格递增',
  sliced.bounds.length === sliced.shards.length &&
  sliced.bounds.every((b, i) => b === sliced.shards[i].rows[0][G.P_EA] && (i === 0 || b > sliced.bounds[i - 1])));
ok('lo 片数为 6 左右（4..10）', sliced.shards.length >= 4 && sliced.shards.length <= 10);

console.log('== assemble ==');
const { root, shardObjs, hiRows, loRows } = G.assemble(rows, [{ id: 1, n: 'Test Evo' }], ['attributeAcceleration'], ['ST'], STAMP);
const hiObjs = shardObjs.filter(x => x.name.startsWith('evolab_p'));
const loObjs = shardObjs.filter(x => x.name.startsWith('evolab_l'));
ok('hi 固定 4 片', hiObjs.length === G.SHARD_COUNT && root.shards.length === G.SHARD_COUNT);
ok('lo 片数与 loShards/loBounds 一致', loObjs.length === root.loShards.length && root.loBounds.length === loObjs.length);
ok('所有分片字节 ≤ 0.9MB', shardObjs.every(x => Buffer.byteLength(JSON.stringify(x.obj)) <= G.LO_SHARD_BYTES));
ok('hi 片保留 stamp 且等于根（旧版兼容）', hiObjs.every(x => x.obj.stamp === root.stamp && root.stamp === STAMP));
ok('lo 片不带 stamp', loObjs.every(x => !('stamp' in x.obj)));
ok('根旧口径保持：playerCount=hi 人数 / minOvr / shards', root.playerCount === HI_N && root.minOvr === MIN_OVR && root.shards.join(',') === hiObjs.map(x => x.name).join(','));
ok('根新口径：hiCount/loCount/totalPlayerCount', root.hiCount === HI_N && root.loCount === LO_N && root.totalPlayerCount === HI_N + LO_N);
ok('tiers 清单与分片一致', root.tiers.hi.count === HI_N && root.tiers.lo.count === LO_N &&
  root.tiers.lo.shards.join(',') === root.loShards.join(','));
ok('shardHashes 覆盖全部分片且与 md5 前 8 位一致', (() => {
  const keys = Object.keys(root.shardHashes);
  if (keys.length !== shardObjs.length) return false;
  return shardObjs.every(x => {
    const h = crypto.createHash('md5').update(Buffer.from(JSON.stringify(x.obj))).digest('hex').slice(0, 8);
    return root.shardHashes[x.name] === h && h === G.hash8Of(x.obj);
  });
})());

const allRows = [].concat.apply([], shardObjs.map(x => x.obj.rows));
const hiAll = [].concat.apply([], hiObjs.map(x => x.obj.rows));
const loAll = [].concat.apply([], loObjs.map(x => x.obj.rows));
ok('hi 分片行数之和 = hiCount', hiAll.length === root.hiCount && hiRows.length === HI_N);
ok('lo 分片行数之和 = loCount', loAll.length === root.loCount && loRows.length === LO_N);
ok('全量分片行数 = totalPlayerCount', allRows.length === root.totalPlayerCount && allRows.length === rows.length);
ok('eaId 全量无重复', new Set(allRows.map(r => r[G.P_EA])).size === rows.length);
ok('分片行与输入行集合完全一致', (() => {
  const a = rows.map(r => r[G.P_EA]).sort((x, y) => x - y);
  const b = allRows.map(r => r[G.P_EA]).sort((x, y) => x - y);
  return a.every((v, i) => v === b[i]);
})());

// 端上二分定位模拟：对任意 lo eaId，按 loBounds 找到的片必须包含该行
function loShardIndex(eaId, bounds) {
  let lo = 0, hi = bounds.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bounds[mid] <= eaId) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}
ok('loBounds 二分定位对所有 lo eaId 精确命中', loAll.every(r => {
  const i = loShardIndex(r[G.P_EA], root.loBounds);
  return i >= 0 && loObjs[i].obj.rows.some(x => x[G.P_EA] === r[G.P_EA]);
}));

console.log('\n结果：' + pass + ' 通过 / 0 失败');

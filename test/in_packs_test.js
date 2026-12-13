// 卡池球员数据管线单测：纯函数，不联网、不连云、不写文件。
// 守住四条口径：① pool_id 必须标量 110；② 条数上下限守卫（防清空/防全量）；
//   ③ eaId 去重 + 按总评降序 + 字段精简；④ hash 忽略时间戳/来源，名单变了才重发。
const assert = require('assert');
const T = require('../scripts/gen_in_packs');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '->', e.message); fail++; }
}

const raw = {
  total: 6,
  data: [
    { eaId: 168003907, commonName: 'Kylian Mbappé', overall: 92, rarityName: 'Star Performer', position: 'ST', currentDbPrice: 123456 },
    { eaId: 222222, commonName: 'Repeat', overall: 88, rarityName: 'TOTW', position: 'CM' },
    { eaId: 222222, commonName: 'Repeat dup', overall: 99, rarityName: 'TOTW', position: 'CM' },
    { eaId: 333333, cardName: 'Fallback Name', overall: 85 },
    { eaId: 0, commonName: 'Bad id', overall: 90 },
    { eaId: 444444, commonName: 'Lowest', overall: 80 }
  ]
};

console.log('参数与 URL：');
t('apiUrl 使用标量 pool_id=110', function () {
  assert.strictEqual(T.apiUrl(27), 'https://www.fut.gg/api/fut/players/v2/27/?pool_id=110');
});
t('parseArgs 默认值', function () {
  const o = T.parseArgs(['node', 'x']);
  assert.strictEqual(o.ver, 27);
  assert.strictEqual(o.noUpload, false);
  assert.strictEqual(o.fromFile, '');
});
t('parseArgs 覆盖', function () {
  const o = T.parseArgs(['node', 'x', '--ver', '26', '--no-upload', '--from-file', 'a.json', '--now', '2026-12-13T00:00:00Z']);
  assert.strictEqual(o.ver, 26);
  assert.strictEqual(o.noUpload, true);
  assert.strictEqual(o.fromFile, 'a.json');
  assert.strictEqual(o.now, '2026-12-13T00:00:00Z');
});

console.log('条数守卫：');
t('低于 10 直接拒绝（防数据源改版清空）', function () {
  assert.throws(function () { T.guardCount(9); }, /< 10/);
  assert.throws(function () { T.guardCount(0); }, /< 10/);
});
t('高于 500 直接拒绝（防 pool_id 失效灌全量）', function () {
  assert.throws(function () { T.guardCount(10000); }, /> 500/);
});
t('30 人正常通过；非数字拒绝', function () {
  T.guardCount(30);
  assert.throws(function () { T.guardCount('30'); }, /不是数字/);
});
t('normalizePlayers 对 2 人的快照也必须拒绝', function () {
  assert.throws(function () { T.normalizePlayers({ total: 2, data: raw.data.slice(0, 2) }, 27, 0, 'snapshot'); }, /< 10/);
});

console.log('归一与字段：');
// 用 12 条（复制补足）过守卫，验证去重/排序/字段。
const many = { total: 12, data: raw.data.concat(raw.data.map(function (p, i) { return Object.assign({}, p, { eaId: 500000 + i, overall: 70 + i }); })) };
const out = T.normalizePlayers(many, 27, Date.parse('2026-12-13T01:02:03Z'), 'snapshot');
t('输出字段集合固定', function () {
  assert.deepStrictEqual(Object.keys(out).sort(), ['count', 'eaIds', 'fetchedAt', 'players', 'poolId', 'source', 'ver']);
  assert.strictEqual(out.poolId, 110);
  assert.strictEqual(out.source, 'snapshot');
  assert.strictEqual(out.fetchedAt, '2026-12-13T01:02:03.000Z');
});
t('eaId 去重：重复的 222222 只留一条', function () {
  assert.strictEqual(out.eaIds.filter(function (id) { return id === 222222; }).length, 1);
  assert.strictEqual(out.count, out.eaIds.length);
});
t('eaIds 不含 0，并与 players 顺序一致', function () {
  assert.strictEqual(out.eaIds.indexOf(0), -1);
  assert.deepStrictEqual(out.eaIds, out.players.map(function (p) { return p.eaId; }));
});
t('按总评降序排列', function () {
  for (let i = 1; i < out.players.length; i++) assert.ok(out.players[i - 1].overall >= out.players[i].overall);
});
t('player 字段精简且 cardName 兜底 commonName', function () {
  const first = out.players[0];
  assert.deepStrictEqual(Object.keys(first).sort(), ['commonName', 'eaId', 'overall', 'position', 'price', 'rarityName']);
  const fb = out.players.find(function (p) { return p.eaId === 333333; });
  assert.strictEqual(fb.commonName, 'Fallback Name');
  assert.strictEqual(fb.price, 0);
});
t('缺 data 数组直接拒绝', function () {
  assert.throws(function () { T.normalizePlayers({ total: 30 }, 27, 0, 'x'); }, /缺 data/);
});

console.log('hash 幂等：');
t('fetchedAt / source 变化不改变 hash', function () {
  const a = T.normalizePlayers(many, 27, Date.parse('2026-12-13T00:00:00Z'), 'snapshot');
  const b = T.normalizePlayers(many, 27, Date.parse('2026-12-14T09:00:00Z'), 'fut.gg-live');
  assert.strictEqual(T.contentHash(a), T.contentHash(b));
});
t('名单或字段变化则 hash 变化', function () {
  const changed = JSON.parse(JSON.stringify(out));
  changed.players[0].overall += 1;
  assert.notStrictEqual(T.contentHash(out), T.contentHash(changed));
});

console.log('\n结果: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);

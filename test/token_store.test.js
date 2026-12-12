// 代币商城数据管线单测：只测纯函数，不联网、不连云、不写文件。
// 守住五条口径：① 保留 player/pack/evolution/cosmetic 四类（未知类型仍丢）；
//   ② 中文回落英文，页签短名去「代币」；③ 占位不再过滤、过期照过滤；
//   ④ 图片路径只有 cosmetic 用唯一新增的 /ts/ 图，其余全为既有云图；
//   ⑤ 进化详情直达不查表。
const assert = require('assert');
const T = require('../scripts/gen_token_store');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '->', e.message); fail++; }
}

const NOW = Date.parse('2026-12-11T16:00:00Z');
const END = '2027-02-25T07:59:59Z';
const STORE = '2026-12-03T08:00:00Z';

const labels = {
  'pack.20449': ['1 of 4 82+ Gold Player Pick', '82+ 黄金球员挑选 4 选 1（不可交易）'],
  'packDescription.20449': ['Contains 1 Gold Player Pick', '包含 1 个黄金球员挑选'],
  'evolution.2872': ['Pocket Watcher', '空当猎手'],
  'eventToken.5': ['PL Barclaysmen Token', '英超 Barclaysmen 代币'],
  'eventToken.1': ['Gallery Token', '收藏馆代币']
};

const tokens = [
  { eventTokenId: 5, displayName: 'PL Barclaysmen Token', shortName: 'PL Barclaysmen', slug: 'pl-barclaysmen', refreshPeriodDays: 7, weeklyLimit: 0, startTime: STORE, endTime: END, largeIconUrl: 'https://game-assets.fut.gg/2027/event-token-large/5.c55830b1a5f9bc78514aad9f5befabfca2ee8f830e1c7de6084c2b8f4e2a773a.png' },
  { eventTokenId: 1, displayName: 'Gallery Token', shortName: 'Gallery', slug: 'gallery', refreshPeriodDays: 7, weeklyLimit: 0, startTime: STORE, endTime: END, largeIconUrl: 'https://game-assets.fut.gg/2027/event-token-large/1.476ab650547026b1776ce17fea476e17a233010c903b8548a6d346f82f1ac4f2.png' },
  // 无图标 URL 的商店：iconPath 必须为空（端上 wx:if 自动隐藏，不许抛）
  { eventTokenId: 2, displayName: 'Champions Token', shortName: 'Champions', slug: 'champions', refreshPeriodDays: 7, weeklyLimit: 3, startTime: STORE, endTime: END }
];

// 云库映射（eaId → _id）真实口径：2872 → 2683（Pocket Watcher）。
// 直达方案下 detailId 直接取 evolutionId(2683)，evoMap 只用于时序加固的「已入库 id 集合」。
const evoMap = { '2872': '2683' };

const rawItems = [
  { id: 371, eaId: 20038, itemType: 'player', name: 'Alexandre Pato', tokenCost: 750, quantity: 1, purchaseLimit: 1, startTime: STORE, endTime: END, playerItemEaId: 180175, playerUrl: '/players/180175-alexandre-pato/27-180175/', eventTokenId: 5 },
  { id: 372, eaId: 20481, itemType: 'pack', name: '1 of 4 82+ Gold Player Pick', description: 'Contains 1 Gold Player Pick', tokenCost: 35, quantity: 10, purchaseLimit: 10, startTime: STORE, endTime: END, packId: 1804, packEaId: 20449, nameRef: { kind: 'pack', id: 20449 }, descriptionRef: { kind: 'packDescription', id: 20449 }, eventTokenId: 5 },
  { id: 456, eaId: 20498, itemType: 'evolution', name: 'Pocket Watcher', tokenCost: 300, quantity: 1, purchaseLimit: 1, startTime: STORE, endTime: END, evolutionId: 2683, nameRef: { kind: 'evolution', id: 2872 }, eventTokenId: 1 },
  { id: 446, eaId: 20487, itemType: 'cosmetic', name: 'Tornado', tokenCost: 75, quantity: 1, purchaseLimit: 1, startTime: STORE, endTime: END, eventTokenId: 5 },
  { id: 490, eaId: 20687, itemType: 'pack', name: 'FC27 - Placeholder1', tokenCost: 15, quantity: 1, purchaseLimit: 1, startTime: STORE, endTime: END, eventTokenId: 1 },
  { id: 599, eaId: 20999, itemType: 'pack', name: 'Expired pack', tokenCost: 10, quantity: 1, purchaseLimit: 1, startTime: STORE, endTime: '2026-01-01T00:00:00Z', eventTokenId: 1 },
  { id: 600, eaId: 21000, itemType: 'cosmetic', name: 'Chicken Dance', tokenCost: 5, quantity: 1, purchaseLimit: 1, startTime: STORE, endTime: END, eventTokenId: 2 },
  { id: 601, eaId: 21001, itemType: 'player', name: 'URL Fallback Player', tokenCost: 100, quantity: 1, purchaseLimit: 1, startTime: STORE, endTime: END, playerUrl: '/players/50592574-kevin-schade/27-50592574/', eventTokenId: 1 }
];

console.log('字段判定：');
t('itemTypeOf 四类映射 + 未知类型丢弃', function () {
  assert.strictEqual(T.itemTypeOf('player'), 'player');
  assert.strictEqual(T.itemTypeOf('PACK'), 'pack');
  assert.strictEqual(T.itemTypeOf('evolution'), 'evo');
  assert.strictEqual(T.itemTypeOf('cosmetic'), 'cosmetic');
  assert.strictEqual(T.itemTypeOf('banner'), null);
  assert.strictEqual(T.itemTypeOf(null), null);
});
t('zhOf 取 [英文, 中文] 的第二项', function () {
  assert.strictEqual(T.zhOf(labels, 'pack.20449'), '82+ 黄金球员挑选 4 选 1（不可交易）');
  assert.strictEqual(T.zhOf(labels, 'missing.key'), null);
  assert.strictEqual(T.zhOf({}, 'pack.20449'), null);
});
t('refKey 拼 kind.id', function () {
  assert.strictEqual(T.refKey({ kind: 'pack', id: 20449 }), 'pack.20449');
  assert.strictEqual(T.refKey(null), '');
});
t('parsePlayerEaId 优先 playerItemEaId，兜底 URL', function () {
  assert.strictEqual(T.parsePlayerEaId({ playerItemEaId: 180175 }), 180175);
  assert.strictEqual(T.parsePlayerEaId({ playerUrl: '/players/50592574-kevin-schade/27-50592574/' }), 50592574);
  assert.strictEqual(T.parsePlayerEaId({}), 0);
});
t('iconPathOf：从 largeIconUrl 取 hash 前 8 位，无 URL 返回空串', function () {
  const m = { largeIconUrl: 'https://game-assets.fut.gg/2027/event-token-large/5.c55830b1a5f9bc78514aad9f5befabfca2ee8f830e1c7de6084c2b8f4e2a773a.png' };
  assert.strictEqual(T.iconHashOf(m), 'c55830b1');
  assert.strictEqual(T.iconPathOf(m, 5), 'fc27/images/ts/tok_5_c55830b1.webp');
  assert.strictEqual(T.iconPathOf({}, 9), '');
  assert.strictEqual(T.iconPathOf(null, 9), '');
});

t('imagePathOf：外观走唯一新增图，其余全为既有云图', function () {  assert.strictEqual(T.imagePathOf({ playerItemEaId: 180175 }, 'player'), 'fc27/images/180175_card.webp');
  assert.strictEqual(T.imagePathOf({}, 'evo'), 'fc27/images/sp/evo.webp');
  assert.strictEqual(T.imagePathOf({}, 'pack'), 'fc27/images/sp/pack.webp');
  assert.strictEqual(T.imagePathOf({}, 'cosmetic'), 'fc27/images/ts/cosmetic.webp');
  assert.strictEqual(T.imagePathOf({}, 'banner'), '');
});

console.log('单条归一：');
t('pack 中文名与描述来自 nameRef/descriptionRef', function () {
  const r = T.normalizeItem(rawItems[1], { labels: labels, now: NOW });
  assert.strictEqual(r.item.nameZh, '82+ 黄金球员挑选 4 选 1（不可交易）');
  assert.strictEqual(r.item.descriptionZh, '包含 1 个黄金球员挑选');
  assert.strictEqual(r.item.imagePath, 'fc27/images/sp/pack.webp');
  assert.strictEqual(r.item.packEaId, 20449);
});
t('球员名沿用英文，不写 nameZh', function () {
  const r = T.normalizeItem(rawItems[0], { labels: labels, now: NOW });
  assert.strictEqual(r.item.name, 'Alexandre Pato');
  assert.strictEqual(r.item.nameZh, null);
  assert.strictEqual(r.item.playerEaId, 180175);
});
t('进化详情直达：detailId = evolutionId（不再查表）', function () {
  const r = T.normalizeItem(rawItems[2], { labels: labels, evoMap: evoMap, now: NOW });
  assert.strictEqual(r.item.type, 'evo');
  assert.strictEqual(r.item.evoId, 2683);
  assert.strictEqual(r.item.evoDetailId, '2683');
  assert.strictEqual(r.item.nameZh, '空当猎手');
});
t('时序加固：云库已入库才给 detailId，未入库留空防 404', function () {
  const inDb = new Set(['2683', '2712']);
  const ok = T.normalizeItem(rawItems[2], { labels: labels, evoIds: inDb, now: NOW });
  assert.strictEqual(ok.item.evoDetailId, '2683');
  const notInDb = T.normalizeItem(rawItems[2], { labels: labels, evoIds: new Set(['2712']), now: NOW });
  assert.strictEqual(notInDb.item.evoDetailId, '');
  // 不传 evoIds（纯函数单测降级）时直达给值
  const noMap = T.normalizeItem(rawItems[2], { labels: labels, now: NOW });
  assert.strictEqual(noMap.item.evoDetailId, '2683');
});
t('直达不查表：evoMap 键值错配也不会串到别的进化', function () {
  // 旧写法会把 evolutionId(2683) 当 eaId 查表 ⇒ 假命中 2522；直达后不受 evoMap 干扰。
  const badMap = { '2683': '2522' };
  const r = T.normalizeItem(rawItems[2], { labels: labels, evoMap: badMap, now: NOW });
  assert.strictEqual(r.item.evoDetailId, '2683');
});
t('外观项通过：图像走外观图标，名字原样保留', function () {
  const r = T.normalizeItem(rawItems[3], { now: NOW });
  assert.ok(r.item, r.reason);
  assert.strictEqual(r.item.type, 'cosmetic');
  assert.strictEqual(r.item.name, 'Tornado');
  assert.strictEqual(r.item.imagePath, 'fc27/images/ts/cosmetic.webp');
});
t('Placeholder 不再被丢（fut.gg 原样展示当商品）', function () {
  const r = T.normalizeItem(rawItems[4], { now: NOW });
  assert.ok(r.item, r.reason);
  assert.strictEqual(r.item.name, 'FC27 - Placeholder1');
  assert.strictEqual(r.item.imagePath, 'fc27/images/sp/pack.webp');
});
t('过期 / 未知类型各自被过滤', function () {
  assert.strictEqual(T.normalizeItem(rawItems[5], { now: NOW }).reason, 'expired');
  const unk = T.normalizeItem({ id: 2, itemType: 'banner', name: 'X', endTime: END }, { now: NOW });
  assert.strictEqual(unk.reason, 'type:banner');
});
t('缺球员 eaId 的球员项被丢弃（不产空图）', function () {
  assert.strictEqual(T.normalizeItem({ id: 1, itemType: 'player', name: 'No EAID', endTime: END }, { now: NOW }).reason, 'no-player-eaid');
});

console.log('分组产出：');
const out = T.slim({ items: rawItems, storeExpiresAt: END }, tokens, labels, evoMap, 27, NOW, 'snapshot');
t('只输出有商品的商店，且顺序沿用 event-tokens', function () {
  assert.deepStrictEqual(out.stores.map(s => s.tokenId), [5, 1, 2]);
  assert.strictEqual(out.stores[0].title, '英超 Barclaysmen 代币商店');
  assert.strictEqual(out.stores[0].itemCount, 3);
  assert.strictEqual(out.stores[1].itemCount, 3);
  assert.strictEqual(out.stores[2].itemCount, 1);
});
t('页签短名：中文去「代币」，无中文回落 null', function () {
  assert.strictEqual(out.stores[0].shortNameZh, '英超 Barclaysmen');
  assert.strictEqual(out.stores[1].shortNameZh, '收藏馆');
  assert.strictEqual(out.stores[2].shortNameZh, null);
  assert.strictEqual(out.stores[2].title, 'Champions Token');
});
t('商店图标与本身上限：有 URL 才有 iconPath，weeklyLimit 原样透传', function () {
  assert.strictEqual(out.stores[0].iconPath, 'fc27/images/ts/tok_5_c55830b1.webp');
  assert.strictEqual(out.stores[1].iconPath, 'fc27/images/ts/tok_1_476ab650.webp');
  assert.strictEqual(out.stores[2].iconPath, '');          // 无 largeIconUrl ⇒ 空（端上隐藏图标）
  assert.ok(/^https:\/\/game-assets\.fut\.gg\//.test(out.stores[0].iconSrc));
  assert.strictEqual(out.stores[2].iconSrc, '');
  assert.strictEqual(out.stores[0].weeklyLimit, 0);        // 0 = 无每周上限
  assert.strictEqual(out.stores[2].weeklyLimit, 3);
});
t('过滤计数完整（只剩过期）', function () {
  assert.deepStrictEqual(out.skipped, { 'expired': 1 });
});
t('四类齐全（含外观）', function () {
  const types = out.stores.reduce((a, s) => a.concat(s.items.map(i => i.type)), []);
  assert.deepStrictEqual(types.sort(), ['cosmetic', 'cosmetic', 'evo', 'pack', 'pack', 'player', 'player']);
});
t('图片路径：只有外观走 /ts/，其余为既有云图', function () {
  out.stores.forEach(function (s) {
    s.items.forEach(function (i) {
      assert.ok(/^fc27\/images\//.test(i.imagePath), i.imagePath);
      if (i.type === 'cosmetic') assert.strictEqual(i.imagePath, 'fc27/images/ts/cosmetic.webp');
      else assert.ok(i.imagePath.indexOf('/ts/') < 0, i.imagePath);
    });
  });
});
t('contentHash 忽略 fetchedAt（重复跑不白发布）', function () {
  const a = Object.assign({}, out, { fetchedAt: '2026-12-11T16:00:00.000Z' });
  const b = Object.assign({}, out, { fetchedAt: '2026-12-12T01:00:00.000Z' });
  assert.strictEqual(T.contentHash(a), T.contentHash(b));
  const c = JSON.parse(JSON.stringify(a));
  c.stores[0].items[0].tokenCost = 999;
  assert.notStrictEqual(T.contentHash(a), T.contentHash(c));
});

console.log('\n商店有效期与每周重置（fut.gg 口径）：');
t('商店区间取商品 min(start)/max(end)，不是代币生命周期', function () {
  const tk = [{ eventTokenId: 9, displayName: 'T Token', shortName: 'T', slug: 't', refreshPeriodDays: 7, weeklyLimit: 0,
    startTime: '2026-09-03T18:00:00Z', endTime: '2027-10-01T17:59:59Z' }];
  const its = [
    { id: 1, eaId: 1, itemType: 'player', name: 'A', tokenCost: 1, purchaseLimit: 1, startTime: '2026-12-03T08:00:00Z', endTime: '2026-12-18T18:59:59Z', playerItemEaId: 111, eventTokenId: 9 },
    { id: 2, eaId: 2, itemType: 'player', name: 'B', tokenCost: 1, purchaseLimit: 1, startTime: '2026-12-11T19:00:00Z', endTime: '2027-01-14T07:59:59Z', playerItemEaId: 112, eventTokenId: 9 }
  ];
  const o = T.slim({ items: its }, tk, {}, {}, 27, NOW, 'snapshot');
  const s = o.stores[0];
  assert.strictEqual(s.startTime, '2026-12-03T08:00:00Z');    // min(start)
  assert.strictEqual(s.endTime, '2027-01-14T07:59:59Z');      // max(end)，不是代币的 2027-10-01
  assert.strictEqual(s.tokenStartTime, '2026-09-03T18:00:00Z'); // 代币生命周期只留档
  assert.strictEqual(s.tokenEndTime, '2027-10-01T17:59:59Z');
});
t('resetAnchor＝最近一次周四 07:00 UTC', function () {
  const a = T.resetAnchorOf(Date.parse('2026-12-12T11:59:59Z'));
  assert.strictEqual(new Date(a).toISOString(), '2026-12-10T07:00:00.000Z');
  assert.strictEqual(new Date(a).getUTCDay(), 4);   // 周四
  assert.strictEqual(new Date(a).getUTCHours(), 7);
  // 正好踩在锚点上 ⇒ 返回当天，不往前退一周
  assert.strictEqual(new Date(T.resetAnchorOf(Date.parse('2026-12-17T07:00:00Z'))).toISOString(), '2026-12-17T07:00:00.000Z');
  // 早一分钟 ⇒ 回退上周四
  assert.strictEqual(new Date(T.resetAnchorOf(Date.parse('2026-12-17T06:59:00Z'))).toISOString(), '2026-12-10T07:00:00.000Z');
});
t('三个商店 resetAnchor 完全相同（全站统一，不按店递推）', function () {
  const anchors = out.stores.map(function (s) { return s.resetAnchor; });
  assert.strictEqual(anchors.length, 3);
  anchors.forEach(function (a) {
    assert.strictEqual(a, anchors[0]);
    assert.strictEqual(new Date(a).getUTCDay(), 4);
  });
});

console.log('\n代币商城单测：' + pass + ' 过 / ' + fail + ' 败');
if (fail) process.exit(1);

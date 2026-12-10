// 稀有度小卡面上传逻辑单测：`npm test` 会一并执行
//
// 背景（2026-12-10 实测）：CI 的 `Upload rarity card faces to Cloud Storage` 一步耗时 1031s
//   ＝ job 总时长 2261s 的 **46%**，36 张图平均 28s/张。根因两条：
//   ① 上传侧沿用「for 循环逐张 await uploadFile」的**串行**写法，而同仓 upload_images.js
//      早已改用 worker 池并发（CONC=10）——本脚本是漏改的旧写法。
//   ② **无「云端已存在则跳过」检查** ⇒ 36 张每天全部重传（内容一天都没变）。
//
// 本测试守住「跳过已存在」这条新增逻辑的正确性，特别是**不能漏传**这条红线：
//   · 云端存在 ⇒ 跳过（同名即同内容：文件名里的 hash 是 EA 图片内容指纹）
//   · 云端不存在 ⇒ 必须传
//   · 存在性查询失败/返回异常 ⇒ **全部照传**（安全方向退化：宁可多传一次也不漏传）
//   · 返回体与文件名的下标必须严格对齐（getTempFileURL 的 fileList 与入参同序）
//
// ⚠️ 另附一条「下载侧不动」的理由（见 planUploads 用例）：fetch_ci.js 阶段 4b 的判重里
//   `!fs.existsSync(IMG_DIR/file)` 在全新 runner 上恒为 false，看起来像 bug，但它其实
//   是**自愈兜底**——保证本地永远有全套 36 张，上传侧才能发现「云端缺哪张」并补传。
//   若去掉它：下载跳过 ⇒ 本地无文件 ⇒ 云端若被 housekeeping 清掉就永远补不回来。
//   且实测下载只花 ~1s（36 张小图复用球员图片通道），**不是瓶颈**，故本次不动下载侧。
const assert = require('assert');
const { pickExisting, planUploads } = require('../scripts/upload_rarity_images');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '->', e.message); fail++; }
}

// 真实 fileList 形状（见 scripts/probe_progress.js 的批量用法）：
// status 0 = 成功；非 0（含 code）表示文件不存在/无权限。
function fileListOf(items) {
  return { fileList: items.map(function (x) {
    if (x === 'ok') return { status: 0, tempFileURL: 'https://x/' };
    return { status: 404, code: 'NoSuchKey' };
  }) };
}

console.log('云端存在性判定：');
t('status=0 ⇒ 存在', function () {
  const got = pickExisting(fileListOf(['ok']), ['rarity_aaa.webp']);
  assert.strictEqual(got.has('rarity_aaa.webp'), true);
});
t('status!=0 ⇒ 不存在', function () {
  const got = pickExisting(fileListOf(['miss']), ['rarity_aaa.webp']);
  assert.strictEqual(got.has('rarity_aaa.webp'), false);
});
t('有 tempFileURL 即使 status 异常也判存在（兼容 SDK 变体）', function () {
  const got = pickExisting({ fileList: [{ status: 1, tempFileURL: 'https://x/' }] }, ['rarity_aaa.webp']);
  assert.strictEqual(got.has('rarity_aaa.webp'), true);
});
t('返回体与文件名下标严格对齐（混合命中）', function () {
  const names = ['rarity_a.webp', 'rarity_b.webp', 'rarity_c.webp'];
  const got = pickExisting(fileListOf(['miss', 'ok', 'ok']), names);
  assert.deepStrictEqual([...got].sort(), ['rarity_b.webp', 'rarity_c.webp']);
});
t('空 fileList ⇒ 空集合', function () {
  assert.strictEqual(pickExisting(fileListOf([]), []).size, 0);
});
t('返回体缺失（查询失败）⇒ 空集合 ⇒ 触发全量上传（不漏传）', function () {
  assert.strictEqual(pickExisting(null, ['rarity_a.webp']).size, 0);
  assert.strictEqual(pickExisting({}, ['rarity_a.webp']).size, 0);
});
// ⚠️ 实测本仓真实云返回的是 code='SUCCESS'（status 为 undefined），不存在时是
//    code='STORAGE_FILE_NONEXIST' 且无 tempFileURL —— 这两种形状都要判对。
t('真实 SDK 形状：code=SUCCESS ⇒ 存在', function () {
  const got = pickExisting({ fileList: [{ status: undefined, code: 'SUCCESS', tempFileURL: 'https://x/' }] },
    ['rarity_a.webp']);
  assert.strictEqual(got.has('rarity_a.webp'), true);
});
t('真实 SDK 形状：code=STORAGE_FILE_NONEXIST ⇒ 不存在', function () {
  const got = pickExisting({ fileList: [{ status: undefined, code: 'STORAGE_FILE_NONEXIST' }] },
    ['rarity_a.webp']);
  assert.strictEqual(got.has('rarity_a.webp'), false);
});
t('🔴 不确定 ⇒ 判不存在（绝不因信息缺失而漏传）', function () {
  assert.strictEqual(pickExisting({ fileList: [{}] }, ['rarity_a.webp']).size, 0);
  assert.strictEqual(pickExisting({ fileList: [undefined] }, ['rarity_a.webp']).size, 0);
  assert.strictEqual(pickExisting({ fileList: [null] }, ['rarity_a.webp']).size, 0);
});

console.log('上传计划（跳过已存在）：');
t('云端已有 ⇒ 剔除', function () {
  const todo = planUploads(['rarity_a.webp', 'rarity_b.webp'], new Set(['rarity_a.webp']));
  assert.deepStrictEqual(todo, ['rarity_b.webp']);
});
t('云端全有 ⇒ 空计划（零上传）', function () {
  const todo = planUploads(['rarity_a.webp'], new Set(['rarity_a.webp']));
  assert.deepStrictEqual(todo, []);
});
t('云端查询失败（空集合）⇒ 全部要传（安全方向退化，绝不漏传）', function () {
  const todo = planUploads(['rarity_a.webp', 'rarity_b.webp'], new Set());
  assert.deepStrictEqual(todo, ['rarity_a.webp', 'rarity_b.webp']);
});
t('保持原顺序', function () {
  const todo = planUploads(['a', 'b', 'c'], new Set(['b']));
  assert.deepStrictEqual(todo, ['a', 'c']);
});
t('接受数组形式的 existed（不强制 Set）', function () {
  const todo = planUploads(['a', 'b'], ['a']);
  assert.deepStrictEqual(todo, ['b']);
});

console.log('\n稀有度上传单测：' + pass + ' 过 / ' + fail + ' 败');
if (fail) process.exit(1);

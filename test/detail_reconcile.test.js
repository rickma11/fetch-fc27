// 详情六维对账判据单测（2026-12-03）。
// 验证：整面污染命中（不依赖具体 99）、差1正常放过、真实99不误伤、新卡无详情跳过。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { findSuspicious } = require('../scripts/detail_reconcile');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '->', e.message); fail++; }
}

// 列表项形状：normFaceStats 从 faceStats 对象取六维
function item(id, faces) {
  return { eaId: id, faceStats: faces };
}
function faces(p, s, pa, d, de, ph) {
  return { pace: p, shooting: s, passing: pa, dribbling: d, defending: de, physicality: ph };
}

console.log('=== detail_reconcile 判据 ===');

t('整面污染(DEF 85→99)命中，且不依赖99这个具体值', () => {
  const list = [item(1, faces(82, 84, 82, 84, 85, 88))];
  const det = { 1: faces(82, 84, 82, 84, 99, 88) };
  assert.deepStrictEqual(findSuspicious(list, det, 2), [1]);
});

t('任意数值的整面漂移(不是99)同样命中', () => {
  const list = [item(2, faces(80, 75, 70, 78, 66, 82))];
  const det = { 2: faces(80, 75, 70, 78, 88, 82) }; // DEF +22
  assert.deepStrictEqual(findSuspicious(list, det, 2), [2]);
});

t('差1（两接口口径误差）放过', () => {
  const list = [item(3, faces(84, 86, 81, 83, 77, 80))];
  const det = { 3: faces(84, 85, 81, 82, 77, 81) };
  assert.deepStrictEqual(findSuspicious(list, det, 2), []);
});

t('真实99（strength高但face一致）不误伤', () => {
  // Akinfenwa：attributes.attributeStrength=99，但六维 face 两表一致
  const list = [item(4, faces(60, 88, 55, 62, 40, 92))];
  const det = { 4: faces(60, 88, 55, 62, 40, 92) };
  assert.deepStrictEqual(findSuspicious(list, det, 2), []);
});

t('无详情文档的新卡跳过（交新增流程）', () => {
  const list = [item(5, faces(70, 70, 70, 70, 70, 70)), item(6, faces(80, 80, 80, 80, 80, 80))];
  const det = { 6: faces(80, 80, 80, 80, 80, 80) };
  assert.deepStrictEqual(findSuspicious(list, det, 2), []);
});

t('多张混合：只返回可疑卡，稳定排序', () => {
  const list = [item(10, faces(82, 84, 82, 84, 85, 88)), item(11, faces(70, 70, 70, 70, 70, 70)), item(12, faces(84, 86, 81, 83, 77, 80))];
  const det = {
    10: faces(82, 84, 82, 84, 99, 88), // 脏
    11: faces(70, 70, 70, 70, 70, 71), // 差1
    12: faces(84, 85, 81, 82, 77, 81)  // 差1
  };
  assert.deepStrictEqual(findSuspicious(list, det, 2), [10]);
});

t('阈值可配：minDiff=3 时差2放过', () => {
  const list = [item(7, faces(80, 80, 80, 80, 80, 80))];
  const det = { 7: faces(80, 80, 80, 80, 82, 80) }; // 差2
  assert.deepStrictEqual(findSuspicious(list, det, 2), [7]);
  assert.deepStrictEqual(findSuspicious(list, det, 3), []);
});

// ── 接线断言：主抓取脚本真的用了对账名单 + 带 _cb 绕缓存 ─────────────────────
const ciSrc = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'fetch_ci.js'), 'utf8');
t('fetch_ci.js 读取对账名单并入 changedIds', () => {
  assert.ok(/detail_reconcile\.json/.test(ciSrc), '未引用 detail_reconcile.json');
  assert.ok(/changedIds\.push/.test(ciSrc.slice(ciSrc.indexOf('detail_reconcile.json') - 200, ciSrc.indexOf('detail_reconcile.json') + 1200)), '名单未并入 changedIds');
});
t('fetch_ci.js 详情请求带 _cb 绕缓存', () => {
  assert.ok(/\?_cb=\$\{Date\.now\(\)\}/.test(ciSrc), '详情 URL 未带 _cb');
});
const wf = fs.readFileSync(path.resolve(__dirname, '..', '.github', 'workflows', 'fetch-fc27.yml'), 'utf8');
t('workflow 有 Reconcile detail faces 步骤且注入 TCB 凭证', () => {
  assert.ok(/Reconcile detail faces/.test(wf), 'workflow 缺 Reconcile 步骤');
  const seg = wf.slice(wf.indexOf('Reconcile detail faces'), wf.indexOf('Reconcile detail faces') + 600);
  assert.ok(/TCB_ENV_ID/.test(seg) && /TCB_SECRET_ID/.test(seg) && /TCB_SECRET_KEY/.test(seg), 'Reconcile 步骤缺 TCB 凭证');
});

console.log('\n' + (fail === 0 ? 'ALL PASS' : 'FAILED') + '  pass=' + pass + ' fail=' + fail);
process.exit(fail === 0 ? 0 : 1);

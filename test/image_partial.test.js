// test/image_partial.test.js —— 图片部分下载失败的记账护栏
// 2026-12-24 实锤：50609940 James McConnell 卡面 403、头像成功，旧逻辑仍写入整人完整签名 +
// cardSig ⇒ 后续每日按签名跳过，云端永久缺 _card.webp。本测试守住「按人全量成功才记账」。
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' | ' + (e && e.message)); }
}

const ciSrc = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'fetch_ci.js'), 'utf8');
const seg = ciSrc.slice(ciSrc.indexOf('const expected = {};'), ciSrc.indexOf("'待上传球员:'"));

t('逐任务标记 t.ok 成功位', () => {
  assert.ok(/t\.ok = ok;/.test(ciSrc), 'worker 未记录每任务成功位');
});
t('按 eaId 汇总应下/成功张数', () => {
  assert.ok(/expected\[t\.eaId\]/.test(seg) && /e\.total\+\+/.test(seg) && /e\.ok\+\+/.test(seg),
    '缺按人汇总');
  assert.ok(/t\.ok && fs\.existsSync\(t\.file\)/.test(seg), '成功判定未同时校验文件落盘');
  assert.ok(/!t\.aliasFile \|\| fs\.existsSync\(t\.aliasFile\)/.test(seg), '成功判定未校验签名图副本');
});
t('不完整球员排除出 _tasks.json 与 pending，并撤销 it.cardSig', () => {
  assert.ok(/if \(e\.ok === e\.total\) continue;/.test(seg), '未按全量成功放行');
  assert.ok(/delete index\[eaId\];/.test(seg), '不完整球员未从上传清单排除');
  assert.ok(/delete cardSigsPending\[String\(eaId\)\];/.test(seg), '不完整球员未从签名 pending 排除');
  assert.ok(/delete it\.cardSig;/.test(seg), '不完整球员未撤销 it.cardSig');
  assert.ok(/_img_incomplete\.json/.test(seg), '不完整名单未落盘供告警读取');
});
t('三通道探测失败会退避重探，仍全挂则 exit 10', () => {
  const probeSeg = ciSrc.slice(ciSrc.indexOf('let channel = await dl.probe'), ciSrc.indexOf('const expected = {};'));
  assert.ok(/await new Promise\(r => setTimeout\(r, 3000\)\);/.test(probeSeg), '缺退避重探（须用内联 Promise，runImageStage 无局部 sleep）');
  assert.ok(/两次|含重探/.test(probeSeg) && /process\.exit\(10\)/.test(probeSeg), '全挂未 exit 10');
});
t('探测可用但整批全败也 exit 10', () => {
  assert.ok(/imgStats\.done === 0 && imgStats\.failed > 0/.test(ciSrc), '缺整批全败守卫');
});

console.log('\n' + (fail === 0 ? 'ALL PASS' : 'FAILED') + '  pass=' + pass + ' fail=' + fail);
process.exit(fail === 0 ? 0 : 1);

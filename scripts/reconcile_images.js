#!/usr/bin/env node
// 日级图片对账（2026-12-25）：核对云库 players_fc27 中带 cardSig 的球员所需图片是否齐全。
//
// 背景：12-24 50609940（卡面 403 却写完整签名）与 12-25 两张新卡（三通道全挂却静默放行）
//       暴露同一类问题——图片失败不会让数据管线报错，缺口可能长期滞留云端。
//       本脚本在每日 Fetch 成功后做一次「云库 ↔ 云存储」对账：
//         · 读所有带 cardSig 的球员（换过脸/近期重传过的人）
//         · 核对 {eaId}_card_{sig}.webp、{eaId}_card.webp、imagePath 非空时的 {eaId}.webp
//         · 缺失清单写 images_out/_img_missing.json（gitignore），stdout 输出 missing_count=N
//       由 workflow 据此自动 dispatch mode=images-only 补图并推 Server酱告警。
//
// 用法：node scripts/reconcile_images.js [--ver 27]
// 退出码：恒 0（对账是检测层，不判 CI 失败；结果看 missing_count 与清单文件）
const fs = require('fs');
const path = require('path');
const cloudbase = require('@cloudbase/node-sdk');
const { resolve } = require('./tcb_env');

const argv = process.argv.slice(2);
const i = argv.indexOf('--ver');
const VER = String(i >= 0 ? argv[i + 1] : '27');
const cred = resolve();
if (cred.missing && cred.missing.length) {
  console.log('[对账] 无 TCB 凭证，跳过');
  console.log('missing_count=0');
  process.exit(0);
}

const app = cloudbase.init({ env: cred.ENV_ID, secretId: cred.SECRET_ID, secretKey: cred.SECRET_KEY, timeout: 60000 });
const db = app.database();
const _ = db.command;
const PREFIX = 'cloud://' + cred.ENV_ID + '.636c-' + cred.ENV_ID + '-1475854307/fc' + VER + '/images/';
const CONC = 24;
const OUT = path.resolve(__dirname, '..', 'images_out', '_img_missing.json');

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const docs = [];
  for (let p = 0; p < 20; p++) {
    const r = await db.collection('players_fc' + VER).where({ cardSig: _.exists(true) })
      .skip(p * 1000).limit(1000).get();
    docs.push.apply(docs, r.data);
    if (r.data.length < 1000) break;
  }
  const cache = new Map();
  async function exists(fn) {
    if (cache.has(fn)) return cache.get(fn);
    let v = false;
    for (let a = 0; a < 2 && !v; a++) {
      try {
        const r = await app.downloadFile({ fileID: PREFIX + fn });
        v = !!(r && r.fileContent && r.fileContent.length);
      } catch (e) { await sleep(500); }
    }
    cache.set(fn, v);
    return v;
  }
  const missing = [];
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= docs.length) return;
      const d = docs[idx];
      const id = String(d.eaId);
      const sigFn = id + '_card_' + d.cardSig + '.webp';
      const cardFn = id + '_card.webp';
      const files = [sigFn, cardFn];
      if (d.imagePath) files.push(id + '.webp');
      const bad = [];
      for (const f of files) if (!(await exists(f))) bad.push(f);
      if (bad.length) missing.push({ eaId: id, name: d.commonName || d.lastName || '', files: bad });
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ generatedAt: new Date().toISOString(), total: docs.length, count: missing.length, missing }, null, 2));
  console.log('[对账] 已核对', docs.length, '名带 cardSig 球员 | 缺图', missing.length, '人');
  if (missing.length) {
    console.log('::warning::[IMG_MISSING] ' + missing.length + ' 人缺图（' +
      missing.slice(0, 10).map(x => x.eaId + ':' + x.name).join(', ') + '）→ 将触发 images-only 自愈');
  }
  console.log('missing_count=' + missing.length);
})().catch(e => {
  console.error('[对账] 异常:', e && e.message || e);
  console.log('missing_count=0');
  process.exit(0);
});

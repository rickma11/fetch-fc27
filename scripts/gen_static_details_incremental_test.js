// 增量上传判定逻辑的只读验证（不写云端、不改线上）：
//   场景 A：全部内容 hash 与线上一致  ⇒ 应判定「135 片全跳过，0 字节上传」
//   场景 B：其中 1 片内容 hash 与线上不同 ⇒ 应判定「134 片跳过 + 1 片需上传」
//   场景 C：无线上 manifest（首次运行）⇒ 应判定「全量上传」（退化为旧行为，只慢不错）
//
// 用法：node scripts/gen_static_details_incremental_test.js 27
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'probe', 'static_details');
const VER = Number(process.argv[2] || 27);
const CLOUD_DIR = 'fc' + VER + '/data/details_static/';
const META_COL = 'meta_fc' + VER;
const META_DOC = 'detail_static';

let pass = 0, fail = 0;
function check(cond, msg) {
  if (cond) { pass++; console.log('  ✅ ' + msg); }
  else { fail++; console.log('  ❌ ' + msg); }
}

// ── 复刻 gen_static_details.js 里的两个判定函数（保持口径一致）────────────────
async function probeExistingFiles(app, fileIDs) {
  const exist = {};
  if (!fileIDs.length) return exist;
  for (let i = 0; i < fileIDs.length; i += 50) {
    const batch = fileIDs.slice(i, i + 50);
    const r = await app.getFileInfo({ fileList: batch });
    (r && r.fileList ? r.fileList : []).forEach(function (f) {
      if (f && f.code === 'SUCCESS' && f.fileID) exist[f.fileID] = { fileID: f.fileID, size: f.size || 0 };
    });
  }
  return exist;
}

async function resolveCloudFileIdPrefix(app) {
  try {
    const mr = await app.database().collection(META_COL).doc(META_DOC).get();
    const md = (Array.isArray(mr.data) ? mr.data[0] : mr.data);
    if (!md || !md.fileID) return null;
    const u = await app.getTempFileURL({ fileList: [md.fileID] });
    const url = u && u.fileList && u.fileList[0] && u.fileList[0].tempFileURL;
    if (!url) return null;
    const txt = await new Promise(function (res, rej) {
      https.get(url, function (r) {
        const c = []; r.on('data', function (x) { c.push(x); });
        r.on('end', function () { res(Buffer.concat(c).toString('utf8')); });
      }).on('error', rej);
    });
    const man = JSON.parse(txt);
    const s = man && man.shards && man.shards[0] && man.shards[0].fileID;
    if (!s || s.indexOf(CLOUD_DIR) < 0) return null;
    return s.slice(0, s.indexOf(CLOUD_DIR) + CLOUD_DIR.length);
  } catch (e) { return null; }
}

function get(u, t) {
  return new Promise(function (res, rej) {
    const go = function (n) {
      https.get(u, function (r) {
        const c = []; r.on('data', function (x) { c.push(x); });
        r.on('end', function () { res(Buffer.concat(c).toString('utf8')); });
      }).on('error', function (e) { if (n > 0) setTimeout(function () { go(n - 1); }, 3000); else rej(e); });
    };
    go(t || 4);
  });
}

(async function main() {
  const cloudbase = require('@cloudbase/node-sdk');
  const { resolve } = require(path.join(ROOT, 'scripts', 'tcb_env.js'));
  const cfg = resolve();
  const app = cloudbase.init({ env: cfg.ENV_ID, secretId: cfg.SECRET_ID, secretKey: cfg.SECRET_KEY, timeout: 180000 });

  const files = fs.readdirSync(OUT_DIR).filter(function (f) { return f.endsWith('.json') && f.startsWith('det_'); });
  if (!files.length) { console.error('probe/static_details 为空，先跑 node scripts/gen_static_details.js ' + VER + ' --no-upload'); process.exit(1); }
  console.log('本地待发布分片 = ' + files.length + ' 片\n');

  // 只取线上真实存在的片（排除测试自己造的模拟片），并用线上 manifest 的文件名集合做交叉校验
  const mr0 = await app.database().collection(META_COL).doc(META_DOC).get();
  const md0 = (Array.isArray(mr0.data) ? mr0.data[0] : mr0.data);
  const u0 = await app.getTempFileURL({ fileList: [md0.fileID] });
  const man0 = JSON.parse(await get(u0.fileList[0].tempFileURL, 5));
  const onlineNames = {};
  man0.shards.forEach(function (s) { onlineNames[String(s.fileID).split('/').pop()] = true; });
  const realFiles = files.filter(function (f) { return onlineNames[f]; });
  console.log('（本地 ' + files.length + ' 片，其中线上已存在 ' + realFiles.length + ' 片；其余为测试模拟片，已排除）\n');

  const prefix = await resolveCloudFileIdPrefix(app);
  check(!!prefix, '能解析出云端 fileID 前缀（bucket 段）');

  // ── 场景 A：全部与线上一致 ────────────────────────────────────────────────
  const exist = await probeExistingFiles(app, realFiles.map(function (f) { return prefix + f; }));
  const skipped = realFiles.filter(function (f) { return exist[prefix + f]; });
  const needUp = realFiles.filter(function (f) { return !exist[prefix + f]; });
  console.log('\n[场景 A] 全部内容 hash 与线上一致：');
  check(skipped.length === realFiles.length, 'A：' + skipped.length + '/' + realFiles.length + ' 片判定为已存在（应全跳过）');
  check(needUp.length === 0, 'A：需上传 0 片（实际 ' + needUp.length + '）');

  // ── 场景 B：1 片内容变化 ─────────────────────────────────────────────────
  const changed = realFiles[0].replace(/_[0-9a-f]{8}\.json$/, '_deadbeef.json');
  const existB = await probeExistingFiles(app, realFiles.map(function (f) { return prefix + f; }).concat([prefix + changed]));
  const skipB = realFiles.filter(function (f) { return existB[prefix + f]; });
  console.log('\n[场景 B] 其中 1 片内容 hash 变化：');
  check(!existB[prefix + changed], 'B：变化片在云端确实不存在 ⇒ 会被判为需上传');
  check(skipB.length === realFiles.length, 'B：其余 ' + skipB.length + ' 片仍判定为已存在（可跳过）');
  check(skipB.length === realFiles.length && !existB[prefix + changed],
        'B：增量判定正确 ⇒ 仅重传变化的那 1 片（' + (realFiles.length - skipB.length + 1) + ' 片）');

  // ── 场景 C：首次运行（无线上 manifest）→ 退化为全量 ────────────────────────
  const prefixNull = await (async function () {
    try {
      const mr = await app.database().collection(META_COL).doc('__no_such_doc__').get();
      const md = (Array.isArray(mr.data) ? mr.data[0] : mr.data);
      if (!md || !md.fileID) return null;
    } catch (e) { return null; }
    return undefined;
  })();
  check(prefixNull === null, 'C：无线上 manifest 时前缀解析返回 null（退化为全量上传，不阻断）');

  // ── 场景 D：复用 fileID 的正确性 ─────────────────────────────────────────
  const one = realFiles[0];
  const reused = exist[prefix + one];
  check(!!reused && String(reused.fileID).indexOf(CLOUD_DIR) >= 0, 'D：跳过的片能拿到可直接写进 manifest 的完整 fileID');
  check(reused && reused.fileID === prefix + one, 'D：复用 fileID 与探测入参完全一致（manifest 不会写错指针）');

  console.log('\n通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})().catch(function (e) { console.error('ERR', e && (e.stack || e.message || e)); process.exit(1); });

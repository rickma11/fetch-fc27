// 详情分层静态化生成脚本（取代 gen_hot_details.js，方案 docs/35，2026-10-16）。
//
// 目标：把**全部**球员的详情文档（details_fc{ver}）按 **评分段 + 联赛/国家队** 烤成云存储静态 JSON，
//       端上经 utils/cloudJson.js#getStaticShardRecord 直读、零云函数调用（详见 docs/35）。
//
// 与旧 gen_hot_details 的关键区别：
//   - 不依赖 player_hot 浏览埋点（旧方案因此与 P4 冲突），改为纯按 overall/league/nation 分层。
//   - 2026-10-17 起**全覆盖**（docs/35 §14）：85+ / 80-84 五大热门 / 75-84 按 rating / ≤74 五大+热门
//     按联赛·国家队×rating 三段 / **≤74 长尾按 rating 单分桶 tail_r{r}**（实测 8212 人≈36MB，
//     每桶 0.9-2.8MB → SPLIT_LIMIT 自动拆 1-3 part）。云函数只剩「当日新入库球员」兜底。
//   - ≤74 五大/热门按「联赛或国家队 × rating 三段(70-74/65-69/≤64)」切，点击触发时只下该段（下载更小）。
//
// 分类函数 classifyKey(p, big5, hot) 必须与端上 utils/cloudJson.js#shardKeyOf 逐字一致（同一份口径）。
//
// 原子发布：所有分片先上传到云存储，最后才写 meta 元文档（detail_static）指向 manifest。
//   任何上传失败 → 不写 meta → 线上仍是「上一次成功的全量」→ 端上自动读昨天，无感回退。
//
// 文件名稳定性三件套（2026-10-17，docs/36）：① 分页 orderBy('_id','asc') 保证 records 顺序确定；
//   ② 分片内容 deep-sort keys 后序列化（canon），不随 DB 字段顺序漂移；③ manifestShards 按 key+part
//   双键排序，不随并发上传完成序漂移。三者共同保证「数据没变 → 文件名逐字节稳定 → 零累积」。
//
// 复用 gen_hot_details.js 已验证的上传稳态：cloudbase.init({timeout:180000}) + 单文件 3 次重试 / race=200s + 4 并发 + 回读校验。
//
// 用法：node scripts/gen_static_details.js [ver] [--no-upload]
//   环境变量：FC_VER（默认 27）、DETAILS_TIMEOUT_MS（默认 20min）
//   --no-upload：只本地计算 + 落盘到 probe/static_details/，打印分层体积与解析到的 大五/热门 名单，不上传。

'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cloudbase = require('@cloudbase/node-sdk');
const pbl = require('./player_blacklist');   // 球员黑名单（suppress.json players 段，生成层过滤）

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'probe', 'static_details');
fs.mkdirSync(OUT_DIR, { recursive: true });

const VER = Number(process.argv[2] || process.env.FC_VER || 27);
const NO_UPLOAD = process.argv.indexOf('--no-upload') >= 0;
const SCHEMA_VERSION = 1;
const DET_COL = 'details_fc' + VER;
const META_COL = 'meta_fc' + VER;
const CLOUD_DIR = 'fc' + VER + '/data/details_static/';
const META_DOC = 'detail_static';
const HARD_TIMEOUT_MS = Number(process.env.DETAILS_TIMEOUT_MS || 60 * 60 * 1000);

// —— 五大联赛（按名解析 eaId，避免硬编码数字）——
const BIG5_NAMES = ['Premier League', 'LALIGA EA SPORTS', 'Serie A Enilive', 'Bundesliga', 'Ligue 1 McDonald\'s'];
// —— 热门国家（含中国，可增删；按名解析 eaId）——
const HOT_NAMES = ['England', 'Germany', 'Spain', 'France', 'Italy', 'Portugal', 'Brazil', 'Argentina',
  'Netherlands', 'United States', 'China PR', 'Korea Republic', 'Mexico', 'Japan'];

function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

// 分类口径单一真源：与端上 eafc-miniapp/utils/detailShardKey.js 逐字节相同的副本
// （CI 只 checkout fetch-fc27，跨仓 require 不可行；漂移由 gen_static_details_test.js#R8 检测）。
// band74 亦从真源导出，勿在本文件另抄一份。
const _detailShardKey = require('./detailShardKey.js');
const band74 = _detailShardKey.band74;   // 仅供本文件内 ≤74 体积预检/日志用（分类一律走 classifyKey）
function classifyKey(p, big5, hot) {
  return _detailShardKey.shardKeyOf(p, big5 || [], hot || []);
}

function loadEnv() {
  const f = path.join(ROOT, '.env.local');
  const out = {};
  if (fs.existsSync(f)) {
    fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach(function (ln) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/.exec(ln);
      if (m) out[m[1]] = m[2].trim();
    });
  }
  return out;
}
function initCloud() {
  const env = loadEnv();
  const envId = process.env.TCB_ENV_ID || env.TCB_ENV_ID;
  const sid = process.env.TCB_SECRET_ID || env.TCB_SECRET_ID;
  const skey = process.env.TCB_SECRET_KEY || env.TCB_SECRET_KEY;
  if (!envId || !sid || !skey) throw new Error('缺 TCB_ENV_ID / TCB_SECRET_ID / TCB_SECRET_KEY（来自 env 或 .env.local）');
  return cloudbase.init({ env: envId, secretId: sid, secretKey: skey, timeout: 180000 });
}
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

// 规则 116/100：@cloudbase/node-sdk 从 CI runner→COS 偶发卡死 + uploadFile 假成功（返回成功但内容残缺）。
// 统一封装：SDK 硬超时(180s,见 initCloud) + 多次重试(带退避) + race=200s(>SDK timeout 让其先自我中止) + 回读校验。
// ⚠️ 关键：node-sdk 的 downloadFile 返回 { fileContent: Buffer }（不是 wx 端的 tempFilePath），
//    回读必须用 rb.fileContent；旧实现误用 dl.tempFilePath → 真实上传时 verifyUpload 抛「path 为 undefined」。
//
// 🔴 2026-12-05 加固（实测事故：run#64 / 12-05 02:00 北京 那一跑整轮失败）：
//   症状：135 个分片传到第 134 个时连续 3 次 `read ECONNRESET` → 抛错中止整轮
//        → meta 元文档未写 → 线上仍是上一次成功的全量（实测陈旧 35 小时，12-04 02:01 → 12-05 12:48）。
//   病因：① 重试只有 3 次且**无退避**（瞬时 ECONNRESET 连续命中同一窗口）；② 单片失败直接 throw，
//        把「1 个分片的网络抖动」放大成「整轮发布失败、一天的数据全废」。
//   对策：① 重试 3 → 4 次并加指数退避（5s/15s/45s）；② 单片失败不再中止整轮，
//        收集到失败队列继续传其余分片，收尾再串行补传一轮；补传仍失败才中止（**原子性不变：不写 meta ⇒ 线上仍回退上一份成功产物**）。
const UPLOAD_ATTEMPTS = 4;
const UPLOAD_BACKOFF_MS = [5000, 15000, 45000];   // 第 n 次失败后等待多久再试
async function uploadWithRetry(app, cloudPath, buf, expectBytes) {
  expectBytes = expectBytes || (buf && buf.length) || 0;
  // 大分片（>2MB）自适应放宽：4 并发共享带宽时 3.4MB 单流可能 >200s（R116 实测 CI→COS 单流 ~10-30KB/s）
  const RACE_MS = expectBytes > 2 * 1024 * 1024 ? 600000 : 200000;
  let lastErr;
  for (let i = 0; i < UPLOAD_ATTEMPTS; i++) {
    try {
      const up = await Promise.race([
        app.uploadFile({ cloudPath: cloudPath, fileContent: buf }),
        new Promise(function (_, rej) { setTimeout(function () { rej(new Error('uploadFile 超时 ' + RACE_MS + 'ms')); }, RACE_MS); })
      ]);
      const fileID = (up && up.fileID) || '';
      if (!fileID) throw new Error('上传未拿到 fileID');
      const rb = await app.downloadFile({ fileID: fileID });
      const rbBuf = rb && rb.fileContent;
      if (!rbBuf || !rbBuf.length) throw new Error('回读空');
      if (expectBytes && rbBuf.length !== expectBytes) throw new Error('回读字节数不符 ' + rbBuf.length + ' != ' + expectBytes);
      return fileID;
    } catch (e) {
      lastErr = e;
      console.error('  ⚠️ 上传/回读尝试 ' + (i + 1) + '/' + UPLOAD_ATTEMPTS + ' 失败: ' + (e && e.message || e));
      if (i < UPLOAD_ATTEMPTS - 1) {
        const wait = UPLOAD_BACKOFF_MS[Math.min(i, UPLOAD_BACKOFF_MS.length - 1)];
        console.error('    ↻ 退避 ' + (wait / 1000) + 's 后重试');
        await new Promise(function (r) { setTimeout(r, wait); });
      }
    }
  }
  throw lastErr || new Error('uploadWithRetry 全部 ' + UPLOAD_ATTEMPTS + ' 次失败');
}

// 🔴🔴 2026-12-05 增量上传（解 CI 带宽瓶颈，run#64/#65 连续两跑 failed 的根因）：
//   实测 CI runner → 云存储单流仅 20-45 KB/s（run#65：19 分钟只传 71/135 片，23 分钟后 uploadFile 超时）；
//   而本机直发 1.4-7.6 MB/s。差距 30-300 倍 ⇒ 全量重传 94MB 在 CI 上必然超时。
//
//   关键洞察：**分片文件名 = 内容 hash**（`det_<key>_p<part>_<hash>.json`，hash 来自分片内容）。
//   ⇒ 内容没变的分片，文件名也不变 ⇒ 云端那份就是我们要的那份，**根本不需要重传**。
//   实测（2026-12-05）：当天生成的 135 片与线上 135 片内容 hash **100% 相同** ⇒ 增量后可上传 0 字节。
//
//   做法：上传前先用 getFileInfo 批量探测每个目标 fileID 是否已存在（每批 ≤50，135 片 3 批仅 1.6 秒），
//        已存在 ⇒ 跳过上传、直接复用云端 fileID（manifest 照常写，保证端上取到的是同一份）。
//   效果：日常只有风格/属性变化的少数分片需要重传（通常几片 ⇒ 几 MB）⇒ CI 单次几分钟内跑完。
//
//   ⚠️ 前提：探测必须用**完整 fileID**（cloud://<env>.<bucket>/<path>），不是 cloudPath。
//      bucket 段从线上已有 manifest 的 fileID 里取（同一环境恒定），首次运行无线上 manifest 时退化为全量上传。
//   ⚠️ 探测失败不得阻断发布：任何异常都退化为「全量上传」（旧行为），只慢不错。
async function probeExistingFiles(app, fileIDs) {
  const exist = {};                       // fileID -> {fileID, size}
  if (!fileIDs.length) return exist;
  try {
    for (let i = 0; i < fileIDs.length; i += 50) {
      const batch = fileIDs.slice(i, i + 50);
      const r = await app.getFileInfo({ fileList: batch });
      (r && r.fileList ? r.fileList : []).forEach(function (f) {
        if (f && f.code === 'SUCCESS' && f.fileID) exist[f.fileID] = { fileID: f.fileID, size: f.size || 0 };
      });
    }
    console.log('  [增量] 探测完成：已存在 ' + Object.keys(exist).length + ' / ' + fileIDs.length);
  } catch (e) {
    console.warn('  [增量] 探测失败 → 退化为全量上传：' + (e && (e.message || e.errMsg) || e));
    return {};
  }
  return exist;
}

// 从线上已有 manifest 里取出 cloud fileID 的 bucket 前缀（`cloud://<env>.<bucket>/` + CLOUD_DIR）。
// 取不到（首次运行/线上 manifest 缺失）⇒ 返回 null ⇒ 调用方退化为全量上传。
async function resolveCloudFileIdPrefix(app) {
  try {
    const mr = await app.database().collection(META_COL).doc(META_DOC).get();
    const md = (Array.isArray(mr.data) ? mr.data[0] : mr.data);
    if (!md || !md.fileID) return null;
    const u = await app.getTempFileURL({ fileList: [md.fileID] });
    const url = u && u.fileList && u.fileList[0] && u.fileList[0].tempFileURL;
    if (!url) return null;
    const https = require('https');
    const txt = await new Promise(function (res, rej) {
      https.get(url, function (r) {
        const c = []; r.on('data', function (x) { c.push(x); });
        r.on('end', function () { res(Buffer.concat(c).toString('utf8')); });
      }).on('error', rej);
    });
    const man = JSON.parse(txt);
    const s = man && man.shards && man.shards[0] && man.shards[0].fileID;
    if (!s || s.indexOf(CLOUD_DIR) < 0) return null;
    return s.slice(0, s.indexOf(CLOUD_DIR) + CLOUD_DIR.length);   // 含结尾 '/'
  } catch (e) {
    return null;
  }
}

function shortHash(str) { return crypto.createHash('sha256').update(str).digest('hex').slice(0, 8); }

// canonical 序列化（2026-10-17，docs/36 风险 R1）：DB 文档字段顺序会随 update 漂移
// （MongoDB 系 $set 新字段追加到文档末尾），直接 JSON.stringify(records) 会让「同内容不同字节序」
// → 文件名 hash 假变 → F-1「数据没变则文件名稳定/零累积」失效、F-2 增量无从比对。
// 统一 deep-sort keys 后序列化（content 与 hash 同源受益）；端上只读 records 值、不关心 key 顺序。
// ⚠️ 必须留在文件级作用域：module.exports 要引用它（曾在 main() 内定义 → ReferenceError）。
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canon(v[k]);
    return out;
  }
  return v;
}

async function main() {
  const watchdog = setTimeout(function () { console.error('WATCHDOG TIMEOUT'); process.exit(5); }, HARD_TIMEOUT_MS);
  let app = null;
  try { app = initCloud(); } catch (e) { console.error('云初始化失败：', e.message); process.exit(3); }
  if (NO_UPLOAD) console.log('\n[precheck] --no-upload：仅本地计算 + 落盘，跳过云存储上传与元文档写入');

  console.log('===== gen_static_details ver=' + VER + ' =====');

  // 1) 扫描全表，收集 {overall, league.eaId, nation.eaId} + 名称→eaId 映射 + 分类入桶
  const buckets = {};                 // key -> [records]
  const leagueNameToId = {};          // norm(name) -> eaId
  const nationNameToId = {};
  const leagueRawName = {};           // eaId -> 原始 name（用于日志）
  const nationRawName = {};
  let scanned = 0, kept = 0, skipped = 0, missingFields = 0;
  let skip = 0;
  const PAGE = 1000;
  while (true) {
    // 稳定分页（2026-10-17，docs/36 风险 R1）：显式按 _id 升序。DB 自然顺序无保证，
    // 跨次运行 records 顺序漂移会直接改变分片内容 → 文件名 hash 假变。_id 插入后不变，可安全 skip 分页。
    const r = await app.database().collection(DET_COL).orderBy('_id', 'asc').skip(skip).limit(PAGE).get();
    const docs = (r && r.data) || [];
    if (!docs.length) break;
    for (const d of docs) {
      scanned++;
      const league = (d.league && typeof d.league === 'object') ? d.league : null;
      const nation = (d.nation && typeof d.nation === 'object') ? d.nation : null;
      const overall = Number(d.overall) || 0;
      const lgId = league ? Number(league.eaId) || 0 : 0;
      const ntId = nation ? Number(nation.eaId) || 0 : 0;
      if (league && league.name) { leagueNameToId[norm(league.name)] = lgId; leagueRawName[lgId] = league.name; }
      if (nation && nation.name) { nationNameToId[norm(nation.name)] = ntId; nationRawName[ntId] = nation.name; }
      if (!overall) { missingFields++; skipped++; continue; }
      // big5/hot 在分类时才知道，先不分类；等解析出名单再统一分类
      const rec = {};
      for (const k of Object.keys(d)) rec[k] = d[k];   // 保留 _id：与 get_player_detail 返回的 r.data 逐字段等价（零回归）
      (buckets.__raw = buckets.__raw || []).push({ overall: overall, lgId: lgId, ntId: ntId, rec: rec });
    }
    skip += docs.length;
    if (docs.length < PAGE) break;
  }
  console.log('  扫描详情文档', scanned, '，缺 overall 跳过', missingFields);

  // 2) 解析 大五/热门 的 eaId 集合
  const big5 = BIG5_NAMES.map(function (n) { return leagueNameToId[norm(n)] || 0; }).filter(Boolean);
  const hot = HOT_NAMES.map(function (n) { return nationNameToId[norm(n)] || 0; }).filter(Boolean);
  console.log('  五大联赛 eaId =', big5.map(function (id) { return id + '(' + (leagueRawName[id] || '?') + ')'; }).join(', '));
  console.log('  热门国家 eaId =', hot.map(function (id) { return id + '(' + (nationRawName[id] || '?') + ')'; }).join(', '));
  // 未解析到的告警（帮助修正名单拼写）
  BIG5_NAMES.forEach(function (n) { if (!leagueNameToId[norm(n)]) console.warn('  ⚠️ 五大联赛未匹配:', n); });
  HOT_NAMES.forEach(function (n) { if (!nationNameToId[norm(n)]) console.warn('  ⚠️ 热门国家未匹配:', n); });

  // 3) 统一分类入桶（__raw -> 各 key 桶）
  let raw = buckets.__raw || [];
  delete buckets.__raw;
  // 球员黑名单（2026-10-27）：分桶前剔除被屏球员（suppress.json players 段，与端上 utils/suppress.js 同源）
  // ⇒ 静态分片不含被屏球员，详情页走「未找到」。detail 文档 = {...p} 展开，必带 eaId/commonName。
  {
    const _bl = await pbl.loadBlacklist();
    const _pf = pbl.applyBlacklist(raw.map(function (it) { return it.rec; }), _bl);
    if (_pf.blockedEaIds.length) {
      const _set = new Set(_pf.blockedEaIds);
      console.log('  🚫 球员黑名单屏蔽', _set.size, '张详情:', Array.from(_set).join(','));
      raw = raw.filter(function (it) { return !_set.has(String(it.rec.eaId)); });
    }
  }
  for (const item of raw) {
    const p = { overall: item.overall, leagueEaId: item.lgId, nationEaId: item.ntId };
    const key = classifyKey(p, big5, hot);
    if (!key) { skipped++; continue; }     // 长尾 → 云函数
    (buckets[key] = buckets[key] || []).push(item.rec);
    kept++;
  }
  console.log('  静态覆盖', kept, '，长尾走云函数', skipped);

  // 4) 体积预检 + 写盘/上传
  const nowIso = new Date().toISOString();
  const nowTs = Date.now();
  const manifestShards = [];
  let totalBytes = 0;
  const keys = Object.keys(buckets).sort();
  // 超大分片拆 part（R116 补充）：CI→COS 单流 ~10-30KB/s，TCB SDK 对慢速上传有 UserNetworkTooSlow
  // 自我中止保护，>2MB 的单文件实测必挂（nat_14_r74_64 3.4MB 三连挂）。限制单文件 ≤1.2MB；
  // manifest 允许同一 key 多个条目（part），端上按 key 找全部条目合并查找。
  const SPLIT_LIMIT = 1.2 * 1024 * 1024;
  // ⚠️ 分片内容【禁止】放 generatedAt（docs/35 §13-F1）：内容含时间戳 → hash 每次变 → 文件名每次变
  // → 旧分片成孤儿（~54MB/天累积）且每天全量重传。时间戳只留 manifest/meta；端上只读 records。
  // canonical 序列化见文件级 canon()（deep-sort keys，防 DB 字段顺序漂移导致 hash 假变）。
  function buildShardTask(key, records, partIdx, partCount) {
    const content = JSON.stringify({ schemaVersion: SCHEMA_VERSION, key: key, part: partIdx, parts: partCount, records: records.map(canon) });
    const bytes = Buffer.byteLength(content, 'utf8');
    const hash = shortHash(content);
    const fileName = 'det_' + key + (partCount > 1 ? '_p' + partIdx : '') + '_' + hash + '.json';
    return { key: key, records: records, content: content, bytes: bytes, fileName: fileName, partIdx: partIdx, partCount: partCount };
  }
  const tasks = [];
  keys.forEach(function (key) {
    const records = buckets[key];
    const whole = buildShardTask(key, records, 0, 1);
    if (whole.bytes <= SPLIT_LIMIT) { tasks.push(whole); totalBytes += whole.bytes; return; }
    // 按记录序列化体积贪心切块（用 canon 后的字节数，与最终 content 同源）
    const recStrs = records.map(function (r) { return JSON.stringify(canon(r)); });
    const overhead = JSON.stringify({ schemaVersion: SCHEMA_VERSION, key: key, part: 0, parts: 0, records: [] }).length + 4;
    const parts = [];
    let cur = [], curLen = 0;
    for (let i = 0; i < recStrs.length; i++) {
      if (cur.length && curLen + recStrs[i].length + 1 + overhead > SPLIT_LIMIT) { parts.push(cur); cur = []; curLen = 0; }
      cur.push(recStrs[i]); curLen += recStrs[i].length + 1;
    }
    if (cur.length) parts.push(cur);
    console.log('    ⚠️ 分片 ' + key + ' 超限(' + (whole.bytes / 1024).toFixed(0) + 'KB > ' + (SPLIT_LIMIT / 1024).toFixed(0) + 'KB) 拆为 ' + parts.length + ' 个 part');
    parts.forEach(function (prs, idx) {
      const t = buildShardTask(key, prs.map(function (s) { return JSON.parse(s); }), idx, parts.length);
      tasks.push(t); totalBytes += t.bytes;
    });
  });
  tasks.forEach(function (t) {
    console.log('    分片 ' + t.key + ' 玩家=' + t.records.length + ' 体积=' + (t.bytes / 1024).toFixed(1) + 'KB');
  });
  if (NO_UPLOAD) {
    for (const t of tasks) {
      fs.writeFileSync(path.join(OUT_DIR, t.fileName), t.content);
      manifestShards.push({ key: t.key, fileID: 'local:' + t.fileName, count: t.records.length, part: t.partIdx, parts: t.partCount });
    }
  } else {
    // 🔴🔴 2026-12-05 增量上传：分片文件名 = 内容 hash ⇒ 内容没变 ⇒ 云端已有 ⇒ 跳过上传。
    //    CI runner→云存储仅 20-45KB/s（run#65 19 分钟才传 71/135），全量重传 94MB 必超时；
    //    增量后日常只传真正变化的那几片（实测当天 135 片 hash 与线上 100% 相同 ⇒ 可传 0 字节）。
    const prefix = await resolveCloudFileIdPrefix(app);
    let existing = {};
    if (prefix) {
      const cand = tasks.map(function (t) { return prefix + t.fileName; });
      existing = await probeExistingFiles(app, cand);
      console.log('  [增量] 可跳过 ' + Object.keys(existing).length + ' 片，仅需上传 ' +
                  (tasks.length - Object.keys(existing).length) + ' 片');
    } else {
      console.log('  [增量] 取不到线上 fileID 前缀（首次运行？）→ 全量上传');
    }
    const skipMap = {};
    Object.keys(existing).forEach(function (fid) { skipMap[fid.slice(prefix.length)] = existing[fid]; });

    // 桶 4 并发上传（R116：CI runner→云存储实测单流仅 ~10-80KB/s，串行 69 分片会撞 job 超时）
    // 🔴 2026-12-05：单片失败不再中止整轮 —— 收集到 failedTasks 继续传其余分片，
    //    收尾再串行补传一轮；补传仍失败才中止（原子性不变：不写 meta ⇒ 线上仍回退上一份成功产物）。
    let cursor = 0; let done = 0; let skipped = 0;
    const failedTasks = [];
    async function uploadTask(t) {
      const fileID = await uploadWithRetry(app, CLOUD_DIR + t.fileName, Buffer.from(t.content), t.bytes);
      manifestShards.push({ key: t.key, fileID: fileID, count: t.records.length, part: t.partIdx, parts: t.partCount });
      done++;
      console.log('    [上传 ' + done + '/' + tasks.length + '] ' + t.key + ' OK');
    }
    async function worker() {
      while (cursor < tasks.length) {
        const t = tasks[cursor++];
        // 增量命中：云端已有同 hash 的分片 ⇒ 直接复用，不上传（省带宽，也是 CI 能跑通的关键）
        const hit = prefix && skipMap[t.fileName];
        if (hit) {
          manifestShards.push({ key: t.key, fileID: hit.fileID, count: t.records.length, part: t.partIdx, parts: t.partCount });
          skipped++;
          continue;
        }
        try {
          await uploadTask(t);
        } catch (e) {
          failedTasks.push(t);
          console.error('    [上传失败·待补传] ' + t.key + ' ' + t.fileName + ' → ' + (e && e.message || e));
        }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (failedTasks.length) {
      // 补传轮：串行重传失败片（uploadWithRetry 自带 4 次重试+退避）
      console.log('  ⚠️ 首轮 ' + failedTasks.length + ' 个分片失败，开始补传轮（串行）');
      const stillFailed = [];
      for (const t of failedTasks) {
        try {
          await uploadTask(t);
        } catch (e) {
          stillFailed.push(t);
          console.error('    [补传仍失败] ' + t.key + ' ' + t.fileName);
        }
      }
      if (stillFailed.length) {
        throw new Error('分片上传失败 ' + stillFailed.length + ' 个（补传后仍失败）：' +
          stillFailed.map(function (t) { return t.fileName; }).join(', ') +
          ' ⇒ 本轮不写 meta，线上保持上一份成功产物（原子回退）');
      }
      console.log('  ★ 补传轮全部成功（' + failedTasks.length + ' 个分片）');
    }
    if (skipped) console.log('  ★ 增量跳过 ' + skipped + ' 片（云端已有同内容 hash，未上传）');
  }
  // 排序必须完全确定（2026-10-17，docs/36 事实 E）：同 key 多 part 若只按 key 排，
  // part 顺序 = 4 并发 worker 上传完成序（随机）→ manifestShards 数组顺序不稳 → manifest 文件名 hash 假变。加 part 次级键。
  manifestShards.sort(function (a, b) {
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    return (a.part || 0) - (b.part || 0);
  });
  console.log('  ★ 总静态 JSON 体积(估算)=' + (totalBytes / 1024).toFixed(1) + 'KB (' + (totalBytes / 1024 / 1024).toFixed(2) + 'MB)；分片数=' + keys.length);

  // 5) manifest（含 big5/hot 名单，保证端云一致）
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    ver: VER,
    generatedAt: nowIso,
    big5Leagues: big5,
    hotNations: hot,
    shards: manifestShards
  };
  if (NO_UPLOAD) {
    fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
    console.log('  [precheck] manifest 已落盘 probe/static_details/manifest.json');
  } else {
    const mFileName = 'manifest_' + shortHash(JSON.stringify(manifestShards)) + '.json';
    const mBytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
    const mFileID = await uploadWithRetry(app, CLOUD_DIR + mFileName, Buffer.from(JSON.stringify(manifest)), mBytes);
    // ★ 最后才写 meta 元文档（原子发布）：指向 manifest fileID
    // ⚠️ 字段直接平铺（与 gen_static_lists 同款）；node-sdk doc.set 不吃 {data:{...}} 包裹——
    //    包了会把载荷嵌进名为 data 的字段，端上 readMeta 读 meta.fileID 永远空（CI verify 步骤实测抓到）。
    try {
      await app.database().collection(META_COL).doc(META_DOC).set({ fileID: mFileID, generatedAt: nowTs, schemaVersion: SCHEMA_VERSION, ver: VER, count: kept });
      console.log('  元文档 meta_fc' + VER + '/' + META_DOC + ' 已写（count=' + kept + '）');
    } catch (e) {
      await app.database().createCollection(META_COL).catch(function () {});
      await app.database().collection(META_COL).doc(META_DOC).set({ fileID: mFileID, generatedAt: nowTs, schemaVersion: SCHEMA_VERSION, ver: VER, count: kept }).catch(function (e2) { console.error('  元文档写入失败：', e2.message); });
    }
  }

  console.log('\n===== 完成 =====');
  clearTimeout(watchdog);
  process.exit(0);
}

if (require.main === module) {
  main().catch(function (e) { console.error('ERR', e); process.exit(1); });
}

module.exports = { initCloud: initCloud, main: main, canon: canon };

// 用 Playwright 的真实 Chromium（TLS 指纹正确）绕过 Cloudflare Managed Challenge，
// 在 fut.gg 页面同源内用浏览器原生 fetch 抓 FC{VER} 数据，落盘为 fc27_dump.json。
// 之后由 scripts/fetch_futgg.js --from-dump 做离线成型（不发任何网络请求）。
//
// 两种模式：
//   full        —— 抓全量列表 + 每一条的详情（每周兜底 / 首次建立基线）
//   incremental —— 抓全量列表（便宜），用内容签名与上次快照对比，
//                  只对「新增 / 变化」的卡重抓详情，大幅减少请求量
//
// 签名计算放在 Node 侧（共用 scripts/sig.js），浏览器只负责发请求，
// 这样既能保证签名算法全局唯一，也不受页面 CSP 对动态求值的限制。
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { sigOfRaw, styleSigOfRaw, diffSigs, isGenericRarityName } = require('./sig');
const imgLib = require('./images');
const evoCatalog = require('./evo_rarity_catalog');
const holoLib = require('./holo');
const dl = require('./imgdl');

const VER = 27;
const BASE = `https://www.fut.gg/api/fut/players/v2/${VER}/`;
const DET = `https://www.fut.gg/api/fut/player-item-definitions/${VER}/`;
const OUT = path.resolve(__dirname, '..', 'fc27_dump.json');
const SNAP = path.resolve(__dirname, '..', 'cloud-data', `fc${VER}`, 'snapshot.json');
const RESOLVED = path.resolve(__dirname, '..', 'cloud-data', `fc${VER}`, 'source_resolved.json');
const IMG_DIR = path.resolve(__dirname, '..', 'images_out');
const IMG_CONC = Number(process.env.FC_IMG_CONC || 10);
const FORCE_IMG = String(process.env.FC_IMG_FORCE || '') === '1';
// 单次运行最多下多少张图。0 = 不限。
// 日常跑设个上限，避免某天突然新增大量球员时把任务拖成几小时；
// 首次全量背图用 0（不限）一次性铺完。
const IMG_MAX = Number(process.env.FC_IMG_MAX || 0);

// 模式：环境变量 FC_MODE 优先，其次命令行 --mode=xxx
function argMode() {
  const a = process.argv.find(x => x.startsWith('--mode='));
  return a ? a.slice(7) : '';
}
const MODE_IN = String(process.env.FC_MODE || argMode() || 'auto').toLowerCase();
const LIST_CONC = Number(process.env.FC_LIST_CONC || 5);
const DET_CONC = Number(process.env.FC_DET_CONC || 5);
// 分桶翻页的下限 OVR（上限固定 99）。默认 1 覆盖任何铜卡长尾；如确认最低 OVR 较高可调大以省请求。
const OVR_MIN = Number(process.env.FC_OVR_MIN || 1);

// 跟随用户真实浏览器（Chrome/147），提升过 Cloudflare 的成功率
const UA = process.env.CF_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

// 读取快照（增量对比基线）。
// 2026-12-05 起返回 { sigs, styleSigs }：
//   sigs      —— 主签名 eaId→hash（增量抓取判定用，行为不变）
//   styleSigs —— 风格签名 eaId→hash（比赛风格/化学角色，只用于「要不要通知端上刷新」）
// styleSigs 缺失（首次上线 / 旧快照）时返回 null ⇒ 上层走保护分支，不做风格比对。
function readSnapshot() {
  try {
    const j = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
    const sigs = (j && j.sigs && typeof j.sigs === 'object') ? j.sigs : null;
    const styleSigs = (j && j.styleSigs && typeof j.styleSigs === 'object') ? j.styleSigs : null;
    return { sigs: sigs, styleSigs: styleSigs };
  } catch (e) { return { sigs: null, styleSigs: null }; }
}

function readResolved() {
  try {
    const j = JSON.parse(fs.readFileSync(RESOLVED, 'utf8'));
    return (j && j.map && typeof j.map === 'object') ? j.map : {};
  } catch (e) { return {}; }
}

(async () => {
  let mode = MODE_IN === 'full' ? 'full' : 'incremental';
  // ⚠️ R29k（2026-09-27）：full 也不再「无视快照全抓」—— 快照可用时，full 与 incremental
  //    走同一条 diff 路径（见下方 diffSigs / targets），未变的卡不再重抓详情。
  //    唯一保留 full 真全量的场合是「快照不可用/损坏」= fullFallback，那是安全网不是默认行为。
  //    此前周日 full 每次重抓 19,860 条详情（实测 42min），改造后周日与平日同一量级。
  const snapObj = readSnapshot();
  const snap = snapObj.sigs;
  // fullFallback = true 表示「拿不到基线，本次必须全抓」；dump.mode 也据此置 full，
  // fetch_futgg 侧看到 full 才会成型全部球员（见 fetch_futgg.js#DUMP_MODE）。
  let fullFallback = false;
  if (!snap) {
    console.log('未找到快照 cloud-data/fc' + VER + '/snapshot.json，本次退化为 full 全量抓取');
    fullFallback = true;
    mode = 'full';
  }
  console.log(`抓取模式: ${mode}${snap ? `（快照基准 ${Object.keys(snap).length} 条）` : ''}`);
  // 风格基线是否存在（2026-12-05）。缺失 ⇒ 本次不做风格比对、不把风格变化的人并入 changedIds，
  // 只把基线写进新快照 ⇒ 下次运行起才具备精准判据。
  // ⚠️ 若不保护，基线缺失时「本次全部人的风格签名 ≠ 空」⇒ 2 万张卡全部进 changedIds
  //    ⇒ 全量重抓详情（实测 42min）+ 全量 upsert —— 首次上线绝不能这样。
  const hasStyleBase = !!(snapObj.styleSigs && Object.keys(snapObj.styleSigs).length);
  if (!hasStyleBase) {
    console.log('[风格基线] 快照无 styleSigs 段（首次上线）→ 本次仅建立基线，不比对、不并入 changedIds');
  }

  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const ctx = await browser.newContext({
    userAgent: UA,
    locale: 'en-US',
    viewport: { width: 1280, height: 800 },
    timezoneId: 'America/New_York'
  });
  const page = await ctx.newPage();
  page.on('console', m => console.log('[browser]', m.text()));

  console.log('打开 fut.gg 过 Cloudflare ...');
  await page.goto('https://www.fut.gg/', { waitUntil: 'domcontentloaded', timeout: 60000 });

  // 等待 Cloudflare 放行：轮询同源 API 直到返回 200。
  // 注意 cf_clearance 是 HttpOnly cookie，document.cookie 读不到，只能靠实际请求探测。
  let passed = false;
  for (let i = 0; i < 30; i++) {
    let status = 0;
    try {
      status = await page.evaluate(async (u) => {
        try { const r = await fetch(u, { headers: { Accept: 'application/json' } }); return r.status; }
        catch (e) { return -1; }
      }, `${BASE}?page=1`);
    } catch (e) { status = -2; }
    if (status === 200) { passed = true; console.log(`Cloudflare 已通过（第 ${i + 1} 次尝试）`); break; }
    console.log(`等待 Cloudflare 挑战解除... status=${status} (${i + 1}/30)`);
    await page.waitForTimeout(3000);
  }
  if (!passed) {
    await browser.close();
    console.error('未能通过 Cloudflare（可能弹了交互式验证），退出');
    console.log('::error::[TRANSIENT] Cloudflare 30 次探测未通过，退出码 10（瞬态，可由重试步骤自动重试）');
    process.exit(10);
  }

  // ---------- 阶段 1：抓全量列表（按 overall 分桶翻页，绕过 max_result_window=10000）----------
  //   普通 ?page=N 翻页到第 ~334 页（10000/30）起越窗被截断，低 OVR 卡（如 81426=57 OVR）漏抓。
  //   改法：按 overall 单值分桶（overall__gte=X&overall__lte=X，参数名见 utweb/参考/futgg/filter_taxonomy.md），
  //   每桶命中数远小于 10000，桶内翻页不触窗口；OVR 99→OVR_MIN 全桶并集即完整名单。
  const listRes = await page.evaluate(async ({ BASE, LIST_CONC, OVR_MIN }) => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const r1 = await fetch(`${BASE}?page=1`, { headers: { Accept: 'application/json' } });
    if (!r1.ok) throw new Error('列表第 1 页失败 status=' + r1.status);
    const j1 = await r1.json();
    const meta = {};
    Object.keys(j1).forEach(k => { if (k !== 'data') meta[k] = j1[k]; });
    console.log('列表响应根级字段:', Object.keys(j1).join(','));
    Object.keys(meta).forEach(k => console.log('  元信息 ' + k + ' =', JSON.stringify(meta[k])));

    const first = Array.isArray(j1.data) ? j1.data : [];
    const pageSize = first.length || 30;

    // 按 overall 分桶翻页，绕过 max_result_window=10000 的全局窗口（详见脚本头部说明）。
    // OVR 上限固定 99（FC 最高总评），下限取传入的 OVR_MIN（默认 1，覆盖任何铜卡长尾）。
    // 每个 OVR 桶命中数远小于 10000，桶内翻页不会越窗；全部桶并集即完整名单（含低 OVR 的 81426 等）。
    const OVR_MAX = 99;

    const items = [], seen = new Set(), incompleteOvr = new Map();  // ovr -> 中断页码
    // push 返回「本次新增（去重后）条数」——用于识别 fut.gg 的越界页行为（见 fetchBucket 注释）。
    const push = arr => { let added = 0; for (const it of arr) if (it && !seen.has(it.eaId)) { seen.add(it.eaId); items.push(it); added++; } return added; };
    push(first);  // 第 1 页（无过滤）的卡也并入，下方分桶会去重

    // 单桶翻页：overall__gte/lte 同值，逐页抓到「桶末」为止。
    // ⚠️ 关键坑（2026-09-17 实测）：fut.gg 对**超出末页**的 page 不返回空数组，而是**重复最后一页内容**。
    //    实证：OVR 95 只有 2 人，但 page=5 与 page=100 都照样返回同样 2 人（Pelé / Maradona）。
    //    所以「空页即桶末」这条永远不成立 —— 旧逻辑会把每个桶一路翻到 2000 页上限：
    //    高 OVR 桶（91~99 合计才 ~45 人）白跑上万个请求、进度日志永远停在「累计 45」，
    //    还大幅抬高被限流概率（中段桶正是被这些空转拖慢/触发 429）。
    //    改法：**连续 2 页都没有新增（整页全为已见球员）** 即判定到桶末 → 空转从 2000 页降到 2~3 页。
    // 韧性：某页连续失败时指数退避重试；任一分页（首页或中段）3 次仍失败都记入 incompleteOvr，
    // 稍后由下方兜底循环用更长退避从断点页续翻一次；仍不全则整轮中止（绝不带残缺名单落库）。
    async function fetchBucket(ovr, startPg) {
      let dup = 0, got = 0;                     // dup=连续零新增页数；got=本桶累计新增
      for (let pg = (startPg || 1); pg <= 2000; pg++) {
        let added = -1;                         // -1 = 本页请求未成功
        for (let attempt = 0; attempt < 3 && added < 0; attempt++) {
          try {
            const r = await fetch(`${BASE}?overall__gte=${ovr}&overall__lte=${ovr}&page=${pg}`, { headers: { Accept: 'application/json' } });
            if (r.ok) {
              const j = await r.json();
              if (Array.isArray(j.data) && j.data.length) { added = push(j.data); }
              else { incompleteOvr.delete(ovr); return; }   // 真空页 = 桶末页
            } else if (r.status === 404) { incompleteOvr.delete(ovr); return; }
            else { await sleep(400 * Math.pow(2, attempt)); }   // 指数退避：400/800/1600ms
          } catch (e) { await sleep(400 * Math.pow(2, attempt)); }
        }
        if (added < 0) {
          // 任一分页失败都算中断桶（不只首页）：中段页断掉会让该桶后半段球员整段缺失
          incompleteOvr.set(ovr, pg);
          console.log(`  OVR ${ovr} 中断：本桶 ${got} 人（第 ${pg} 页请求失败，累计 ${seen.size}）`);
          return;
        }
        got += added;
        if (added === 0) {
          if (++dup >= 2) {                      // 连续 2 页全为已见 → 桶末（fut.gg 越界页会重复末页内容）
            incompleteOvr.delete(ovr);
            console.log(`  OVR ${ovr} 完成：本桶 ${got} 人（翻至第 ${pg} 页判定结束，累计 ${seen.size}）`);
            return;
          }
        } else { dup = 0; }
        if (pg % 50 === 0) console.log(`  OVR ${ovr} 进度 page ${pg} 累计 ${seen.size}`);
        await sleep(60);
      }
    }

    // 并发桶：多个 worker 同时翻不同 OVR 桶（桶间互不依赖，仅共享 seen 去重）
    let ovrCursor = OVR_MAX;
    async function w() {
      while (true) {
        const o = ovrCursor--;
        if (o < OVR_MIN) return;
        await fetchBucket(o);
      }
    }
    const bucketCount = OVR_MAX - OVR_MIN + 1;
    await Promise.all(Array.from({ length: Math.min(LIST_CONC, bucketCount) }, w));
    // 限流兜底：中断桶（首页或中段页失败，多为 429/CF）集中退避后从断点页续翻一次，尽量不丢球员
    if (incompleteOvr.size) {
      const retryList = [...incompleteOvr.entries()];
      console.log('⚠️ 中断桶 ' + retryList.length + ' 个（OVR: ' + retryList.map(x => x[0]).join(',') + '），退避 3s 后从断点页续翻…');
      for (const [ovr, pg] of retryList) {
        await sleep(3000);
        await fetchBucket(ovr, pg);
      }
    }
    const stillIncomplete = [...incompleteOvr.entries()];   // [ovr, pg]
    console.log('分桶翻页完成: OVR ' + OVR_MAX + '→' + OVR_MIN + ' 共 ' + bucketCount + ' 桶' + (stillIncomplete.length ? '，⚠️ 仍不完整 ' + stillIncomplete.length + ' 桶（OVR: ' + stillIncomplete.map(x => x[0]).join(',') + '）' : ''));
    console.log('列表抓取完成，去重后', items.length, '人');

    // 「卡片来源」字段自检：确认列表接口真的回传了 isSbc / isObjective / isSeasonPass。
    // fut.gg 前端筛选支持这三个参数，但 item 上是否回传需实证 —— 全为 0 说明标记没被回传，
    // 「卡片来源」筛选会把所有卡静默归入「卡池」，那时需改用 ?is_sbc=1 等筛选参数分别抓取打标。
    const srcProbe = { isSbc: 0, isObjective: 0, isSeasonPass: 0, isSpecial: 0, sampled: items.length };
    for (const it of items) {
      if (typeof it.isSbc === 'boolean') srcProbe.isSbc++;
      if (typeof it.isObjective === 'boolean') srcProbe.isObjective++;
      if (typeof it.isSeasonPass === 'boolean') srcProbe.isSeasonPass++;
      if (typeof it.isSpecial === 'boolean') srcProbe.isSpecial++;
    }
    console.log('卡片来源字段自检:', JSON.stringify(srcProbe));
    if (srcProbe.isSbc === 0 && srcProbe.isObjective === 0) {
      console.log('⚠️ 列表接口未回传来源标记（isSbc/isObjective 全缺失）→ 卡片来源筛选将全部落「卡池」');
    }

    return { items, meta, pageSize, totalPages: null, count: items.length, incomplete: stillIncomplete };
  }, { BASE, LIST_CONC, OVR_MIN });

  // ---------- 列表完整度守卫（2026-12-24）：任一分页/整桶重试后续翻仍失败 → 本轮名单不完整，直接中止 ----------
  // 残缺名单交给 fetch_futgg 会把「没抓到的卡」判成下架（removedIds）→ upload_db 误删云库球员（不可逆）。
  // 归为瞬态失败：exit 10（workflow 重试步骤据此自动重试一次）。
  if (Array.isArray(listRes.incomplete) && listRes.incomplete.length) {
    console.log('::error::[TRANSIENT] 分桶翻页仍有 ' + listRes.incomplete.length + ' 个中断桶（OVR: ' + listRes.incomplete.map(x => x[0]).join(',') + '），名单不完整，已阻断写入');
    console.error('⚠️ 中断桶名单：' + listRes.incomplete.map(x => 'OVR ' + x[0] + '@p' + x[1]).join(', '));
    await browser.close();
    process.exit(10);
  }

  // ---------- 安全闸：列表抓取异常偏少，一律阻断，避免把云库写成残缺数据 ----------
  // 正常全量名单约 21000 人；若中段 OVR 桶被限流/遗漏，listRes.items 会远小于此。
  // 此时若继续落库，会把云库中「本次没抓到的」球员当作不存在 ⇒ 不可逆损坏。
  //   ① full：old 是 clearDocs + 全量重插，幸存的中段球员会被删；
  //   ② 增量（R29k 之后 full 也走 diff）：这不足 19000 条会被**全部判成新增**并写库，
  //      云库里其余两万条同样没人 revis ⇒ 同样残缺。
  // 因此判据不再看 mode，而是无条件看条数。宁可中断本次 run，也比写成残缺数据强（下次重跑即可恢复）。
  // 阈值取 19000 留出合理余量。
  if (listRes.items.length < 19000) {
    console.error('⚠️ 列表抓取异常偏少（' + listRes.items.length + ' 人，预期 ~21000）——疑似中段 OVR 桶被限流/遗漏。');
    console.error('⚠️ 已阻断全量落库，防止云库被清空成残缺数据。请检查网络/限流后重跑（韧性重试已记录失败桶）。');
    // 数据异常（非网络重试耗尽）：exit 20 → workflow 不自动重试，交人工/次日排查
    console.log('::error::[DATA] 列表条数 < 19000，退出码 20（数据守卫，确定性错误，不自动重试）');
    await browser.close();
    process.exit(20);
  }

  // ---------- 全息卡采集结果的跨阶段传递（阶段 3.5 产出 → 图片阶段 / dump 消费）----------
  // 数据模型与抓取路径见 scripts/holo.js 头部。三个关键事实：
  //   · 全息变体**不在列表里**（19797 人里 164 人有 pristine 全息版本，变体全是独立 item）；
  //   · 详情接口的 itemVariants **恒为 []**（已实锤）⇒ 只能走 definition-data 批量端点；
  //   · 全量查很便宜（396 批 + 变体补查，并发 8 约 2 分钟）⇒ 每轮全量查，答案完整。
  // holoMap      —— { 基础eaId: 变体卡面相对路径 }，图片阶段据此下载 {基础eaId}_holo.webp 并算进签名
  // holoDump     —— { 基础eaId: {type, variantEaId, path} }，写进 dump 供 fetch_futgg 离线回写数据库
  // holoComplete —— 全部批次成功才为 true（决定清单能否删幽灵条目、fetch_futgg 能否动库字段）
  // ⚠️ images-only 模式抢在阶段 3.5 之前跑，这里保持空 ⇒ 该模式改用上一轮落盘的清单兜底。
  let holoMap = {};
  let holoDump = {};
  let holoComplete = false;

  // ---------- FC_IMG_ONLY：只下图片、不抓详情/不落库（images-only 模式）----------
  // 图片下载只需要列表里的 imagePath（阶段 1 已拿到），不依赖详情（阶段 3）。
  // 因此 images-only 在阶段 1 抓列表后直接跑图片并退出，省掉最慢的详情抓取与数据落库。
  //
  // ⚠️ 全息卡面走的是独立的 definition-data 批量阶段（阶段 3.5），本模式抢在它之前跑 ⇒
  //    这里用上一轮落盘的 holo.json 清单兜底（见 runImageStage 顶部）。日常 incremental/full
  //    都会正经跑阶段 3.5，全息信息每轮刷新。
  if (String(process.env.FC_IMG_ONLY || '') === '1') {
    if (String(process.env.FC_IMG || '1') !== '0') {
      console.log('[images-only] 仅下载球员图片（跳过详情抓取与数据落库）');
      const imgOnlyStats = await runImageStage();
      console.log('[images-only] 图片下载完成，_tasks.json 已写出，结束（不落库）| 成功', imgOnlyStats.done, '失败', imgOnlyStats.failed);
    } else {
      console.log('[images-only] FC_IMG=0，无图片可下，直接结束');
    }
    await browser.close();
    process.exit(0);
  }

  // ---------- 阶段 2：Node 侧算签名 + 差异比对 ----------
  const sigs = {};
  for (const it of listRes.items) sigs[it.eaId] = sigOfRaw(it);

  const curIds = Object.keys(sigs);
  // R29k：不再按 mode 分叉 —— full 也走 diff（snap 为 null 时 diffSigs 内部返回全量 + fullFallback）
  const diff = diffSigs(snap, sigs);
  const newIds = diff.newIds, changedIds = diff.changedIds, removedIds = diff.removedIds;

  // ---------- 幽灵孪生卡黑名单（cleanup_ghost_dups.js 产出，dup_ghost_ids.json）----------
  // fut.gg 自 2026-09-15 起对一批转会/更新球员「同一张卡同时返回新旧两个 id」，
  // 每日列表仍会带回老 id → 若不处理会重新入库形成幽灵孪生。两份动作防复发：
  //   1) 从本次列表剔除老 id —— 不再 upsert 回云库（也省图片下载）；
  //   2) 并入 removedIds —— 万一仍有残留文档被 upsert，落库时一并删净。
  const ghostPath = path.resolve(__dirname, '..', 'cloud-data', `fc${VER}`, 'dup_ghost_ids.json');
  let ghostIds = [];
  try { ghostIds = JSON.parse(fs.readFileSync(ghostPath, 'utf8')) || []; } catch (e) { ghostIds = []; }
  if (ghostIds.length) {
    const ghostSet = new Set(ghostIds.map(String));
    const before = listRes.items.length;
    listRes.items = listRes.items.filter(function (it) { return !ghostSet.has(String(it.eaId)); });
    if (listRes.items.length !== before) {
      console.log(`幽灵黑名单过滤：剔除 ${before - listRes.items.length} 条老 id（防复发，来源 ${path.basename(ghostPath)}）`);
    }
    const curRemoved = new Set(removedIds.map(String));
    let added = 0;
    for (const id of ghostIds) { if (!curRemoved.has(String(id))) { removedIds.push(Number(id)); curRemoved.add(String(id)); added++; } }
    if (added) console.log('幽灵黑名单并入 removedIds:', added, '条');
  }
  // 快照被判定不可用 → 已在上方把 mode 置为 full，这里再兜一层（newIds 此时已是 curIds，幂等）
  if (diff.fullFallback) {
    console.log('快照不可用，本次按全量处理');
    newIds.length = 0; newIds.push.apply(newIds, curIds);
    changedIds.length = 0; removedIds.length = 0;
  }
  // ---------- 卡片来源自愈（2026-09-18）----------
  // 赛季通行证 / 任务奖励的**归属只能从详情接口判定**：列表只给 isObjective，拿不到
  // premiumSeasonPassLevel / standardSeasonPassLevel（实测列表接口根本没有这两个字段，
  // 全库 isSeasonPass 也恒为 null）。所以带来源标记的卡必须每次重抓详情，否则一张已入库的
  // 通行证卡会永远停在「任务奖励」下（增量模式靠签名比对，它的列表内容不变 → 永不重抓）。
  // 计入 changedIds（而不是单独一个数组）：让 fetch_futgg 的增量 needSet 也包含它们，
  //   从而走到 buildDetail 之后的「详情回写 cardSource」那一步。
  // ⚠️ 必须放在 targets 计算之前 —— targets 是 changedIds 的快照拼接。
  // 代价可控：这类卡常年只有几十张（2026-09-18 实测 21 张）。
  // ⚠️ R29k：判据从 `mode !== 'full'` 改成 `!fullFallback`。原先靠「周日 full 抓全部」顺带兜住
  //    这些迟到归属；full 也走增量后周日不再抓全部，兜底角色必须改由这段自愈承担（仍然更省：
  //    只抓几十~几百条，而不是 19,860 条）。快照不可用时 fullFallback=true ⇒ 本段跳过（本就全抓）。
  if (!fullFallback) {
    const known = new Set(newIds.concat(changedIds).map(String));
    const resolved = readResolved();
    let flagged = 0;
    let special = 0;
    for (const it of listRes.items) {
      const id = String(it.eaId);
      if (known.has(id)) continue;
      const r = resolved[id] || {};
      // 卡片来源自愈：来源标记卡只有「归属未解析」才强制重抓详情；
      // 解析后（有 seasonPassLevel 或确认是 objective）不再每日重抓。
      if ((it.isObjective === true || it.isSeasonPass === true) && !r.sp) {
        changedIds.push(it.eaId);
        known.add(id);
        flagged++;
      }
      // SBC 积分自愈：特殊稀有度卡只有「还没拿到 gradingScore」才强制重抓详情；
      // 已解析的卡跳过，极晚才到的评分同样由本段兜（周日 full 抓全部的那层兜底已取消）。
      // 这省掉约 330 张/天的重复请求。
      if (!isGenericRarityName(it.rarityName) && !r.sbc && !known.has(id)) {
        changedIds.push(it.eaId);
        known.add(id);
        special++;
      }
    }
    if (flagged) console.log('卡片来源自愈：未解析归属卡强制重抓详情', flagged, '条');
    if (special) console.log('SBC积分自愈：未拿到 sbcPoints 的特殊稀有度卡强制重抓详情', special, '条');
  }

  // ---------- 详情六维对账自愈（2026-12-03）----------
  // 上游详情接口偶发整面污染（如 DEF 六字段临时全 99），列表签名不变 ⇒ 增量管线看不见，
  // 脏值一旦入库就永久滞留（ABA：上游恢复后终态与基线相同）。workflow 的 Reconcile 步骤
  // 已提前比对 players_fc27 与 details_fc27 六维，把差值 >=2 的卡写进名单文件。
  // 这里并入 changedIds ⇒ 走正常重抓详情+写库链路（带 _cb 绕开 fut.gg 边缘缓存脏值）。
  // 名单缺失/损坏一律跳过（fail-open），不阻断抓取。
  if (!fullFallback) {
    try {
      const recPath = path.resolve(__dirname, '..', 'cloud-data', `fc${VER}`, 'detail_reconcile.json');
      const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
      const ids = Array.isArray(rec.ids) ? rec.ids.map(String) : [];
      if (ids.length) {
        const known = new Set(newIds.concat(changedIds).map(String));
        let added = 0;
        for (const it of listRes.items) {
          const id = String(it.eaId);
          if (ids.indexOf(id) !== -1 && !known.has(id)) {
            changedIds.push(it.eaId);
            known.add(id);
            added++;
          }
        }
        console.log('详情六维对账自愈：强制重抓', added, '条（名单', ids.length, '条，生成于', rec.generatedAt, '）');
      }
    } catch (e) {
      console.log('详情六维对账：名单不可用，跳过（fail-open）', e.message);
    }
  }

  // ---------- 风格签名比对（2026-12-05 新增）----------
  // 目的：找出「比赛风格 / 化学角色」变了、但**主签名没变**的球员。
  //
  // 为什么需要：主签名 sigSource 读的是 chemistryRolesPlusEaIds / chemistryRolesPlusPlusEaIds
  //   （详情接口字段名），而列表接口给的是 rolesPlus / rolesPlusPlus ⇒ 列表侧恒为空
  //   ⇒ 「只改角色」时主签名不变 ⇒ 该球员不进 changedIds ⇒ 详情不重抓 ⇒
  //   云库角色永不更新（定时炸弹，本次顺带修掉）。
  //   比赛风格（playStyleEaIds/playStylePlusEaIds）在主签名里是对的，但为了统一口径，
  //   风格/角色一律用独立的 styleSig 判定。
  //
  // 两个作用：
  //   ① 并入 changedIds ⇒ 走正常「重抓详情 + 写库」链路 ⇒ 云库风格/角色立刻变最新
  //   ② 记进 dump.styleChangedIds ⇒ fetch_futgg 写 changes.json 的 styleChanged 计数
  //      ⇒ 独立 workflow（playstyle-refresh.yml）据此递增 meta_fc27/detail_refresh.version
  //      ⇒ 端上比对到戳变了 ⇒ 强制重拉详情，覆盖本地 24h 缓存里的旧风格。
  //
  // ⚠️ 首轮保护：快照没有 styleSigs 段时（首次上线）**只建基线、不比对、不并入**，
  //    否则 2 万张卡会全部被判定为「风格变化」⇒ 全量重抓详情（42min）。
  const styleSigs = {};
  for (const it of listRes.items) styleSigs[it.eaId] = styleSigOfRaw(it);
  const styleChangedIds = [];
  if (!fullFallback && hasStyleBase) {
    const oldStyle = snapObj.styleSigs;
    const knownIds = new Set(newIds.concat(changedIds).map(String));
    for (const it of listRes.items) {
      const id = String(it.eaId);
      // 新增卡（不在旧基线里）不判为「风格变化」—— 它本来就要落库。
      if (!(id in oldStyle)) continue;
      if (oldStyle[id] !== styleSigs[it.eaId] && !knownIds.has(id)) {
        styleChangedIds.push(it.eaId);
        knownIds.add(id);
      }
    }
    if (styleChangedIds.length) {
      changedIds.push.apply(changedIds, styleChangedIds);
      console.log('风格/角色变化：', styleChangedIds.length, '人 → 并入 changedIds（重抓详情+写库）');
      console.log('  样例:', styleChangedIds.slice(0, 8).map(id => {
        const it = listRes.items.find(x => String(x.eaId) === String(id));
        return (it && (it.commonName || it.name)) || id;
      }).join(', '));
    } else {
      console.log('风格/角色变化：0 人（无需重抓，版本戳不会递增）');
    }
  } else if (fullFallback) {
    console.log('[风格基线] 全量兜底模式 → 本次不做风格比对（仅随快照写入新基线）');
  }

  // R29k：full 也不再全抓 —— 未变的卡直接跳过详情（原先周日 19,860 条全抓 ≈42min）
  const targets = newIds.concat(changedIds);

  console.log('--- 差异统计 ---');
  console.log('列表总数:', curIds.length);
  if (fullFallback) console.log('全量模式(快照不可用兜底): 需抓详情', targets.length, '条');
  else console.log('新增:', newIds.length, '| 变化:', changedIds.length, '| 未变(跳过详情):', curIds.length - targets.length, '| 下架:', removedIds.length);

  // ---------- 阶段 3：抓详情（只抓需要的）----------
  const detRes = await page.evaluate(async ({ DET, ids, DET_CONC }) => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const out = {};
    let cursor = 0, done = 0, failed = 0;
    async function one(id) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // 带随机 _cb 绕开 fut.gg 边缘缓存（2026-12-03）：无 _cb 时 CDN 会把异常值(如 DEF 全99)
          // 缓存住，上游恢复后仍命中旧脏响应；实测带 _cb 立即返回正确值。
          const r = await fetch(`${DET}${id}/?_cb=${Date.now()}_${id}_${Math.random().toString(36).slice(2)}`, { headers: { Accept: 'application/json' } });
          if (r.ok) return await r.json();
          if (r.status === 404) return { data: null };
          await sleep(500 * (attempt + 1));
        } catch (e) { await sleep(500 * (attempt + 1)); }
      }
      return null;
    }
    async function w() {
      while (true) {
        const i = cursor++;
        if (i >= ids.length) return;
        const id = ids[i];
        const raw = await one(id);
        if (raw) out[id] = raw; else failed++;
        done++;
        if (done % 200 === 0 || done === ids.length) {
          console.log('详情进度', done, '/', ids.length, failed ? ('| 失败 ' + failed) : '');
        }
        await sleep(60);
      }
    }
    if (ids.length) await Promise.all(Array.from({ length: DET_CONC }, w));
    return { details: out, failed };
  }, { DET, ids: targets, DET_CONC });

  console.log('详情抓取完成:', Object.keys(detRes.details).length, '条，失败', detRes.failed, '条');

  // ---------- 阶段 3.1：已解析记录维护（支撑 self-heal 豁免）----------
  // 把「已经拿到 sbcPoints / 已经判定卡片来源归属」的 eaId 记下来，增量模式 self-heal
  // 不再对它们每日强制重抓详情。周日 full 全量抓取兜底任何极晚才到的变化。
  {
    const prev = readResolved();
    const map = {};
    for (const k of Object.keys(prev)) map[k] = prev[k];
    for (const id of Object.keys(detRes.details)) {
      const raw = detRes.details[id] || {};
      const d = (raw && raw.data) ? raw.data : (raw || {});
      const r = map[id] || {};
      if (d.gradingScore != null) r.sbc = true;
      if (typeof d.premiumSeasonPassLevel === 'number' || typeof d.standardSeasonPassLevel === 'number') r.sp = true;
      map[id] = r;
    }
    // 列表已标 isObjective 且本次抓了详情的卡 = 任务奖励归属已解析
    for (const it of listRes.items) {
      const id = String(it.eaId);
      if (it.isObjective === true && detRes.details[id] != null) {
        const r = map[id] || {};
        r.sp = true;
        map[id] = r;
      }
    }
    fs.mkdirSync(path.dirname(RESOLVED), { recursive: true });
    fs.writeFileSync(RESOLVED, JSON.stringify({ ver: VER, updatedAt: new Date().toISOString(), map }, null, 2));
    console.log('已解析记录：', Object.keys(map).length, '人（本轮新增详情', Object.keys(detRes.details).length, '）');
  }

  // ---------- 阶段 3.5：全息卡采集（批量 definition-data）----------
  // 见 scripts/holo.js 头部的模型说明。为什么不复用详情：
  //   全息变体是**独立 item 且不在列表里**（263/264），详情接口的 itemVariants 又恒为 []，
  //   所以「基础球员 → 全息变体」这层关系只能从这个批量端点拿。
  // 为什么每次 run 都全量查：便宜（19797 人 = 396 批 × 50，加变体补查并发 8 约 2 分钟），
  //   且与「详情只抓变化球员」的增量策略解耦 ⇒ 每轮答案完整 ⇒ 签名在 full/incremental 天然一致。
  // 实测覆盖（2026-09-22）：19797 人里 264 人带全息面 —— 100 个 holographic + 164 个 pristine，
  //   其中仅 1 个是「自身即全息卡」（Corona 50524813），其余 263 个都是独立变体。
  {
    const t0 = Date.now();
    const q = (ids) => page.evaluate(async ({ DD, ids, BATCH, CONC }) => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const cs = [];
      for (let i = 0; i < ids.length; i += BATCH) cs.push(ids.slice(i, i + BATCH));
      const out = {};
      let failed = 0, cursor = 0, done = 0;
      async function one(c) {
        for (let a = 0; a < 3; a++) {
          try {
            const r = await fetch(DD + '?game=27&slugs=' + c.map(x => '27-' + x).join(','), { headers: { Accept: 'application/json' } });
            if (r.ok) return await r.json();
            await sleep(400 * (a + 1));
          } catch (e) { await sleep(400 * (a + 1)); }
        }
        return null;
      }
      async function w() {
        while (true) {
          const i = cursor++;
          if (i >= cs.length) return;
          const j = await one(cs[i]);
          if (!j) failed++;
          else { const arr = Array.isArray(j.data) ? j.data : []; for (const it of arr) if (it && it.eaId != null) out[String(it.eaId)] = it; }
          done++;
          if (done % 120 === 0 || done === cs.length) console.log('全息进度', done, '/', cs.length, failed ? ('| 失败 ' + failed) : '');
          await sleep(25);
        }
      }
      if (cs.length) await Promise.all(Array.from({ length: CONC }, w));
      return { items: out, failed, batches: cs.length };
    }, { DD: holoLib.DD, ids: ids, BATCH: holoLib.BATCH, CONC: 8 });

    // 第一轮：全量基础球员 → 解出「谁有 pristine 全息版本」以及变体 eaId
    const r1 = await q(curIds);
    const items = r1.items;
    const holoOf = {};
    const needVar = [];
    const seenVar = new Set();
    for (const id of curIds) {
      const hv = holoLib.pickHoloVariant(items[String(id)]);
      if (!hv) continue;
      holoOf[String(id)] = hv;
      // 变体条目不在列表里（第一轮查不到）⇒ 必须补查；万一它自己也在列表里则省一次查询。
      if (!items[String(hv.variantEaId)] && !seenVar.has(hv.variantEaId)) {
        seenVar.add(hv.variantEaId);
        needVar.push(hv.variantEaId);
      }
    }
    // 第二轮：补查变体条目（只为拿它的 cardImagePath）
    let r2 = { items: {}, failed: 0, batches: 0 };
    if (needVar.length) r2 = await q(needVar);
    Object.assign(items, r2.items);

    // 生成清单（基础球员 eaId → 变体卡面路径）与 dump 段
    const newMap = {};
    Object.keys(holoOf).forEach(function (id) {
      const hv = holoOf[id];
      const p = holoLib.cardPathOf(items[String(hv.variantEaId)]);
      if (p) newMap[id] = p;
      holoDump[id] = { type: hv.type, variantEaId: hv.variantEaId, path: p };
    });
    holoComplete = (r1.failed === 0 && r2.failed === 0);

    const oldMap = holoLib.readMap(VER);
    const merged = holoLib.mergeMap(oldMap, newMap, holoComplete);
    holoMap = merged;
    holoLib.writeMap(VER, merged);
    const beforeN = Object.keys(oldMap).length;
    console.log('全息卡采集完成: 基础球员', Object.keys(holoOf).length, '人 | 有卡面', Object.keys(newMap).length,
      '张 | 请求', r1.batches + (r2.batches || 0), '批', holoComplete ? '全部成功' : ('失败 ' + (r1.failed + r2.failed) + '（清单只增不减）'),
      '| 耗时', ((Date.now() - t0) / 1000).toFixed(1) + 's');
    if (Object.keys(merged).length !== beforeN) {
      console.log('全息卡清单已更新: ' + Object.keys(merged).length + ' 人（本轮前 ' + beforeN + ' 人）');
    }
  }

  // ---------- 全息变体过滤（2026-10-03 修「变体被当球员写库」）----------
  // 变体是独立 item，正常不在列表接口里；但促销卡（如 Upamecano 89 命定荣耀）会把它也列出来。
  // 它带自己的 sbcPoints ⇒ 被当成普通球员写库 ⇒ 列表/详情出现重复卡。
  // 用阶段 3.5 解出的 variantEaId 从列表剔除，并并入 removedIds（upload_db 据此删净残留文档，防每日抓取写回）。
  {
    const holoVariantSet = new Set(Object.values(holoDump).map(function (d) { return d && d.variantEaId != null ? Number(d.variantEaId) : null; }).filter(Boolean));
    if (holoVariantSet.size) {
      const before = listRes.items.length;
      listRes.items = listRes.items.filter(function (it) { return !holoVariantSet.has(Number(it.eaId)); });
      if (listRes.items.length !== before) {
        console.log('全息变体过滤：从列表剔除 ' + (before - listRes.items.length) + ' 条变体 item（防当球员写库）');
      }
      const curRemoved = new Set(removedIds.map(String));
      let added = 0;
      holoVariantSet.forEach(function (id) { if (!curRemoved.has(String(id))) { removedIds.push(Number(id)); curRemoved.add(String(id)); added++; } });
      if (added) console.log('全息变体并入 removedIds:', added, '条（下次 upload_db 删净）');
    }
  }

  // ---------- 阶段 4：下载球员图片（按签名增量，全量模式也跳过未变的）----------
  // 抽成 runImageStage()：images-only 模式（FC_IMG_ONLY=1）在阶段 1 抓列表后直接调用并退出，
  //           正常 / data-only 模式在此原位调用。函数体内只看列表的 imagePath，不依赖详情
  //           （唯一例外：全息卡面 holoCardImagePath 由阶段 3.5 的 holoMap 叠加）。
  async function runImageStage() {
  const imgStats = { planned: 0, done: 0, failed: 0, skipped: 0, bytes: 0, channel: '' };

  // 全息卡清单：正常 / data-only 模式已由阶段 3.5 算好（含「批次失败则只增不减」的兜底）；
  // images-only 模式抢在阶段 3.5 之前跑 ⇒ 这里回落到上一轮落盘的清单（随仓库提交，内容完整）。
  if (!Object.keys(holoMap).length) holoMap = holoLib.readMap(VER);

  if (String(process.env.FC_IMG || '1') !== '0') {
    const manifest = imgLib.readManifest(VER);
    const types = imgLib.activeTypes();
    // 本次检出换脸、签名图已生成的 eaId→签名（待 upload_images 确认上传成功后并入 card_sigs.json）
    const cardSigsPending = imgLib.readCardSigsPending(VER);
    // 无头像 / 已在 noportrait 清单的球员 → 图片任务置顶，避免被 FC_IMG_MAX 上限 + 总评降序排序饿死：
    // 否则低总评无头像球员出 _np.webp 会滞后数天（gen_noportrait_cards 必须先从云存储取 _card.webp 建底板），
    // 且他们后来补的真实头像也会因同一上限 + 排序而滞后下载。
    const npManifestPath = path.join(path.resolve(__dirname, '..'), 'cloud-data', `fc${VER}`, 'noportrait.json');
    let npManifest = new Set();
    try {
      const nj = JSON.parse(fs.readFileSync(npManifestPath, 'utf8'));
      npManifest = new Set(Object.keys(nj).map(String));
    } catch (e) { /* 清单缺失不致命，仅失去置顶能力 */ }
    const tasks = [];
    const taskMeta = {};
    const listItemByEa = {};   // eaId → 列表条目（下载不齐时用于撤销 it.cardSig，防 DB 先有签名却无图）
    const typeOrder = {};
    types.forEach((t, i) => { typeOrder[t.key] = i; });
    for (const it of listRes.items) {
      const eaId = it.eaId;
      const ovr = Number(it.overall) || 0;
      // 全息卡面叠加：路径来自阶段 3.5 的批量采集（基础球员 → 全息变体的 cardImagePath，
      // 见 scripts/holo.js）。列表接口的 cardImagePath 是 fut.gg 自绘平版，**变体那张才有全息光效**。
      // ⚠️ 必须在 imgSigOf 之前叠加：签名要吃进这个字段，否则官方面换了内容不会触发重传。
      //    非全息球员不叠（holoMap 里没有），其签名逐字节不变 ⇒ 不会触发全库重下。
      if (holoMap[eaId]) it.holoCardImagePath = String(holoMap[eaId]);
      const sig = imgLib.imgSigOf(it);
      if (!sig) continue;                                   // 该球员没有图片字段
      listItemByEa[eaId] = it;
      // 会升级的卡：强制重传（不被签名跳过）。原因：此前的签名曾记入「含 OVR」值但云端 _card.webp
      // 未真正覆盖，导致「签名匹配→跳过」死锁；且升级卡 OVR 会变，强制可确保云端始终是最新脸。
      // 升级卡数量极少，开销可忽略。
      const isUp = imgLib.isUpgradeRarity(it);
      if (!FORCE_IMG && !isUp && manifest[eaId] === sig) { imgStats.skipped++; continue; }
      // 卡面内容签名（2026-11-27 增量签名图）：只有「本次触发重传」的人才会写 cardSig + 生成签名图文件。
      // 未换脸的球员直接跳过上面这行 ⇒ 库里不写 cardSig ⇒ 端上继续用旧名 _card.webp（零改动、零流量）。
      // EA 换脸 = cardImagePath 里的 hash 变 = cardSig 变 ⇒ 生成 {eaId}_card_{sig}.webp 新 fileID 破缓存。
      // ⚠️ 非升级卡才走签名图（升级卡已有 _card_{ovr}.webp 版本化，不重复传）。
      const cardSig = !isUp ? imgLib.cardSigOf(it) : '';
      if (cardSig) {
        it.cardSig = cardSig;
        // ⚠️ 关键（2026-11-27 修正）：cardSig 的**持久真源是 card_sigs.json**，不是 DB 文档。
        //    DB 落库用 doc(id).set() 整文档覆盖，而 pickPlayer 只在「本次换脸」时才带 cardSig
        //    ⇒ 球员「评分变了但卡面没变」时文档被重写、cardSig 被抹 ⇒ 端上永久回落旧图。
        //    所以：检出换脸 ⇒ 写入 pending（本次已生成签名图，待上传确认）
        //    → upload_images 上传成功后合并进 card_sigs.json（= 图确实在云端）
        //    → fetch_futgg 成型时从 card_sigs.json 取值灌库 ⇒ 增量/full 都不丢。
        cardSigsPending[String(eaId)] = cardSig;
      }
      const files = {};
      let cardUrl = null, cardRawUrl = null;
      for (const t of types) {
        const url = imgLib.srcUrlOf(it, t, false);
        if (!url) continue;
        const name = imgLib.fileNameOf(eaId, t, it);
        if (t.key === 'card') { cardUrl = url; cardRawUrl = imgLib.srcUrlOf(it, t, true); }
        files[t.key] = name;
        // 签名图：card 类型 + 本次触发重传 + 有 cardSig ⇒ 下载后复制一份成 {eaId}_card_{sig}.webp。
        // 与旧名 _card.webp 双传（同内容）：老版本小程序请求旧名照旧出图，新版本按 cardSig 请求新名破缓存。
        // 复用同一次下载（copyFileSync），不增加网络流量。
        const aliasFile = (t.key === 'card' && cardSig)
          ? path.join(IMG_DIR, imgLib.cardSigFileNameOf(eaId, cardSig)) : '';
        if (aliasFile) files.cardSig = path.basename(aliasFile);
        tasks.push({
          eaId, type: t.key, url,
          rawUrl: imgLib.srcUrlOf(it, t, true),
          file: path.join(IMG_DIR, name),
          aliasFile,
          ovr,
          // 置顶标记：当前无头像（!imagePath && cardImagePath）或已在 noportrait 清单内（可能刚补头像）的球员
          pri: ((!it.imagePath && it.cardImagePath) || npManifest.has(String(it.eaId))) ? 1 : 0,
          // 置顶组内顺序：card 先于 portrait（_np 建底板只需 card；补头像时两者都抓）
          typePri: t.key === 'card' ? 0 : (t.key === 'portrait' ? 1 : 2)
        });
      }
      // 全息卡官方面（{eaId}_holo.webp）：类型不在 activeTypes() 内，单独补一个任务
      const holoUrl = imgLib.srcUrlOf(it, imgLib.HOLO_TYPE, false);
      if (holoUrl) {
        const hName = imgLib.fileNameOf(eaId, imgLib.HOLO_TYPE);
        files.holo = hName;
        tasks.push({
          eaId, type: 'holo', url: holoUrl,
          rawUrl: imgLib.srcUrlOf(it, imgLib.HOLO_TYPE, true),
          file: path.join(IMG_DIR, hName),
          ovr: Number(it.overall) || 0,
          pri: 1,          // 稀疏且必须拿到 → 与「无头像」同优先级，避免被 FC_IMG_MAX 上限饿死
          typePri: 3
        });
      }
      // 会升级的卡：额外产出 _card.webp 兜底文件（与版本化 _card_{ovr}.webp 同内容、分别下载上传），
      // 供①旧版小程序（请求 _card.webp）②版本化文件尚未生成时回落，避免破图。
      if (isUp && ovr > 0 && cardUrl) {
        const fbName = String(eaId) + '_card.webp';
        files.cardFb = fbName;
        tasks.push({
          eaId, type: 'card_fb', url: cardUrl,
          rawUrl: cardRawUrl,
          file: path.join(IMG_DIR, fbName),
          ovr,
          pri: 0, typePri: 0
        });
      }
      if (Object.keys(files).length) taskMeta[eaId] = { sig, files };
    }
    // 置顶组优先（pri 降序），组内高总评在前、card 先于 portrait；非置顶组再按总评降序
    tasks.sort((a, b) => (b.pri - a.pri) || (b.ovr - a.ovr) || (a.typePri - b.typePri) || (Number(a.eaId) - Number(b.eaId)));
    const priCount = tasks.filter(t => t.pri).length;
    if (IMG_MAX > 0 && tasks.length > IMG_MAX) {
      console.log(`图片任务 ${tasks.length} 张（其中无头像/清单置顶 ${priCount} 张全部保留），本次上限 ${IMG_MAX} 张（余下下次继续）`);
      tasks.length = IMG_MAX;
    } else if (priCount) {
      console.log(`图片任务 ${tasks.length} 张，无头像/清单置顶 ${priCount} 张`);
    }
    imgStats.planned = tasks.length;
    console.log(`图片下载: 待下载 ${tasks.length} 张（球员 ${Object.keys(taskMeta).length} 人 / 已有签名跳过 ${imgStats.skipped} 人 / 类型 ${types.map(t => t.key).join(',')}）`);

    if (tasks.length) {
      fs.mkdirSync(IMG_DIR, { recursive: true });
      const sink = new dl.ImgSink(page);

      // 探测可用通道：A=Node 侧请求，B=页面内 fetch，C=img + response body
      fs.mkdirSync(IMG_DIR, { recursive: true });
      const probeFile = path.join(IMG_DIR, '_probe.bin');
      let channel = await dl.probe(ctx, page, sink, tasks[0].url, probeFile, UA);
      if (!channel) {
        // 2026-12-25 加固：CF/429 限流是瞬态的，退避 3s 再重探一次
        console.error('[img] 三通道首次探测均不可用，退避 3s 后重探…');
        await new Promise(r => setTimeout(r, 3000));   // runImageStage 作用域内无局部 sleep，勿用 sleep()
        channel = await dl.probe(ctx, page, sink, tasks[0].url, probeFile, UA);
      }
      try { fs.unlinkSync(probeFile); } catch (e) { }
      if (channel === 'C') await dl.disableCache(ctx, page);
      if (!channel) {
        // 通道全挂 ⇒ 新卡会无图入库且按 images.json 跳过，归为瞬态 exit 10
        // ⇒ workflow 的 Retry once if transient failure 自动重试一次（retry=1 防死循环）
        console.error('::error::[TRANSIENT] 三种图片下载通道全部不可用（含重探），退出码 10（交由 workflow 自动重试一次）');
        await browser.close();
        process.exit(10);
      } else {
        imgStats.channel = channel;
        const order = channel === 'A' ? ['A', 'B', 'C'] : channel === 'B' ? ['B', 'C', 'A'] : ['C', 'B', 'A'];
        const pick = (ch, url, file, tmo) =>
          ch === 'A' ? dl.methodA(ctx, url, file, UA)
            : ch === 'B' ? dl.methodB(page, url, file)
              : sink.fetch(url, file, tmo);

        let cursor = 0;
        async function worker() {
          while (true) {
            const i = cursor++;
            if (i >= tasks.length) return;
            const t = tasks[i];
            let lastErr = null, ok = false;
            for (const ch of order) {
              try { imgStats.bytes += await pick(ch, t.url, t.file, 60000); ok = true; break; }
              catch (e) { lastErr = e; }
            }
            if (!ok && t.rawUrl && t.rawUrl !== t.url) {
              // 缩放地址不通 → 退回原图
              for (const ch of order) {
                try { imgStats.bytes += await pick(ch, t.rawUrl, t.file, 90000); ok = true; break; }
                catch (e) { lastErr = e; }
              }
            }
            // 签名图：与旧名同内容，下载成功后复制一份（零额外网络流量）
            if (ok && t.aliasFile) {
              try { fs.copyFileSync(t.file, t.aliasFile); }
              catch (e) { console.warn('[img] 签名图复制失败', t.eaId, String(e && e.message || e)); }
            }
            t.ok = ok;
            if (ok) imgStats.done++;
            else {
              imgStats.failed++;
              if (imgStats.failed <= 5) console.log('[img] 失败', t.eaId, t.type, (lastErr && lastErr.message) || lastErr);
            }
            if ((imgStats.done + imgStats.failed) % 500 === 0) {
              console.log('图片进度', imgStats.done + imgStats.failed, '/', tasks.length,
                '| 失败', imgStats.failed, '| 已下', Math.round(imgStats.bytes / 1048576), 'MB');
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(IMG_CONC, tasks.length) }, worker));
        console.log('图片下载完成: 成功', imgStats.done, '| 失败', imgStats.failed,
          '| 共', Math.round(imgStats.bytes / 1048576), 'MB | 通道', channel);
        // 探测可用但整批全败（如 CDN 后续全部 403/超时）⇒ 同样阻断本轮落库，避免无图数据污染
        if (imgStats.done === 0 && imgStats.failed > 0) {
          console.error('::error::[TRANSIENT] 图片任务全数失败（' + imgStats.failed + ' 张），退出码 10（交由 workflow 自动重试一次）');
          await browser.close();
          process.exit(10);
        }
      }

      // 交给 upload_images.js：只记录「该球员全部任务都下载成功」的文件。
      // 2026-12-24 修复（50609940 卡面 403 事故）：此前按单张文件存在记账、却写入整人完整签名，
      // 头像成功 + 卡面 403 时仍被记成已完成 ⇒ 后续每日按签名跳过，云端永久缺 _card.webp。
      const expected = {};
      for (const t of tasks) {
        const e = expected[t.eaId] || (expected[t.eaId] = { total: 0, ok: 0 });
        e.total++;
        if (t.ok && fs.existsSync(t.file) && (!t.aliasFile || fs.existsSync(t.aliasFile))) e.ok++;
      }
      const index = {};
      for (const t of tasks) {
        if (!fs.existsSync(t.file)) continue;
        const m = index[t.eaId] || (index[t.eaId] = { sig: taskMeta[t.eaId].sig, files: {} });
        m.files[t.type] = path.basename(t.file);
        // 签名图也记进 files（与旧名同内容、不同文件名）⇒ upload_images 会一并上传，
        //   并据此判断「该球员的签名图确实在云端了」→ 才把签名并入 card_sigs.json 真源。
        if (t.aliasFile && fs.existsSync(t.aliasFile)) m.files.cardSig = path.basename(t.aliasFile);
      }
      const incomplete = [];
      for (const eaId of Object.keys(expected)) {
        const e = expected[eaId];
        if (e.ok === e.total) continue;
        incomplete.push(eaId);
        delete index[eaId];
        delete cardSigsPending[String(eaId)];
        const it = listItemByEa[eaId];
        if (it) delete it.cardSig;   // 图不齐 ⇒ 不能让 DB 先带签名，否则端上请求不存在的签名图
      }
      if (incomplete.length) {
        console.log('[img] 图片不完整，已排除（下轮自动重试）:', incomplete.length, '人',
          incomplete.slice(0, 10).join(','));
        // 供 workflow 的「Alert on image missing」告警读取（部分失败但整轮仍 success 时不会静默）
        fs.writeFileSync(path.join(IMG_DIR, '_img_incomplete.json'), JSON.stringify({
          generatedAt: new Date().toISOString(), count: incomplete.length, ids: incomplete
        }));
      }
      fs.writeFileSync(path.join(IMG_DIR, '_tasks.json'), JSON.stringify(index));
      // 本次检出换脸且下载完整的签名写 pending（待上传确认后并入 card_sigs.json 真源）
      if (Object.keys(cardSigsPending).length) {
        imgLib.writeCardSigsPending(VER, cardSigsPending);
        console.log('[img] 本次换脸签名(pending):', Object.keys(cardSigsPending).length, '人');
      }
      console.log('待上传球员:', Object.keys(index).length, '人 →images_out/_tasks.json');
    }
  } else {
    console.log('图片下载已关闭（FC_IMG=0）');
  }

  // ---------- 阶段 4b：稀有度小卡面（筛选弹层展示用）----------
  // 每档稀有度一张官方小卡面（rarityImagePath），全库去重只有几~几十张 → **不受 FC_IMG 开关约束**，
  // data-only 模式也保持更新（体积极小）。复用上方探测好的下载通道；增量判据＝imagePath（含内容
  // hash，EA 换图即变）。清单 cloud-data/fc{ver}/rarity_images.json 记「每档已下到哪个 imagePath」。
  // 上传由 upload_rarity_images.js 负责（与球员图片上传同权限、同通道），云端命名固定为
  // fc{ver}/images/rarity_<内容hash>.webp（键取 imagePath 文件名的 EA 内容指纹，与 images.js 同口径）。
  // 所有档位（含铜/银/金）均下载出图（RARITY_BASE_TIERS 已置空＝不排除任何档；2026-09-18 用户要求纳入基础三档）。
  async function runRarityStage() {
    const st = { planned: 0, done: 0, skipped: 0, failed: 0 };
    try {
      const seen = {};
      for (const it of listRes.items) {
        const rp = it.rarityImagePath;
        const name = String(it.rarityName || '');
        if (!rp || imgLib.RARITY_BASE_TIERS.indexOf(name) >= 0) continue;
        const fk = imgLib.rarityFileKeyOf(rp);
        if (!fk || seen[fk]) continue;
        seen[fk] = { name: name, imagePath: String(rp), file: imgLib.rarityFileNameOf(rp) };
      }
      // 进化专属稀有度目录（fut.gg /evolutions/ SSR）：与名册稀有度同走下方下载/上传通道，
      // 但用 width=500（240 下进化专属图会截断）；产物落盘供 evolab-publish 发布动态字典。
      async function loadEvoCatalog() {
        const catPath = path.resolve(__dirname, '..', 'cloud-data', 'fc' + VER, 'evo_rarity_catalog.json');
        let prev = {};
        try { prev = JSON.parse(fs.readFileSync(catPath, 'utf8')) || {}; } catch (e) { /* 首跑无清单 */ }
        async function fetchHtml() {
          // 1) 已过 CF 的浏览器上下文同源 fetch（2026-12-31 探针实测 runner 200 / 5.1MB / 10 档，~0.7s）：
          //    与主线抓 API / 下载图片同一通道，自带 cf_clearance；直接拿原始 SSR 正文，不经 DOM 序列化。
          try {
            const r = await page.evaluate(async (u) => {
              const res = await fetch(u, { headers: { Accept: 'text/html,application/xhtml+xml' } });
              return { status: res.status, html: await res.text() };
            }, 'https://www.fut.gg/evolutions/');
            if (r && r.status === 200 && r.html && r.html.length > 10000) return { html: r.html, via: 'page-fetch' };
            console.log('[evo-rarity] 同源 fetch 取页未拿到完整正文 status=' + (r && r.status) + ' len=' + (r && r.html ? r.html.length : 0));
          } catch (e) {
            console.log('[evo-rarity] 同源 fetch 取页异常: ' + ((e && e.message) || e));
          }
          // 2) APIRequestContext 直连取原始 SSR HTML：不经 DOM 渲染，避开 page.goto 过早/空壳
          try {
            const r = await ctx.request.get('https://www.fut.gg/evolutions/', {
              headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', Referer: 'https://www.fut.gg/' },
              timeout: 60000
            });
            if (r.ok()) {
              const t = await r.text();
              if (t && t.length > 10000) return { html: t, via: 'ctx.request' };
            }
            console.log('[evo-rarity] APIRequest 取页未拿到完整正文 status=' + (r && r.status()));
          } catch (e) {
            console.log('[evo-rarity] APIRequest 取页异常: ' + ((e && e.message) || e));
          }
          // 3) 回退 Playwright 页面导航（waitUntil load，等 SSR 流完成）
          const resp = await page.goto('https://www.fut.gg/evolutions/', { waitUntil: 'load', timeout: 60000 });
          if (!resp || resp.status() !== 200) throw new Error('status=' + (resp && resp.status()));
          return { html: await page.content(), via: 'page.goto' };
        }
        try {
          const got = await fetchHtml();
          const cat = evoCatalog.parseEvoRarityHtml(got.html, imgLib);
          const n = Object.keys(cat).length;
          console.log('[evo-rarity] 取页 ' + got.via + ' html=' + got.html.length + ' 解析 ' + n + ' 档');
          if (!n) {
            // 关键守卫：解析 0 档（如 Cloudflare 挑战页）绝不覆盖已有清单，防动态目录回退成空
            console.error('[evo-rarity] 解析 0 档，保留已有目录 ' + Object.keys(prev).length + ' 档（不覆盖）');
            return prev;
          }
          // 稀有度化学档案（7 元数值：full / extra{Club,League,Nation} / extraSquad*），写进目录条目 chem；
          // 不再按描述文本判断「满化学」，以后 +1/+2 这类数值型也走同一字段。0 档时保留旧目录的 chem。
          const chem = evoCatalog.parseRarityChemHtml(got.html);
          let chemN = 0;
          Object.keys(cat).forEach(function (k) {
            if (chem[k]) { cat[k].chem = chem[k]; chemN++; }
            else if (!Object.keys(chem).length && prev[k] && prev[k].chem) cat[k].chem = prev[k].chem;
          });
          console.log('[evo-rarity] 化学档案 ' + chemN + ' 档' + (chemN ? '：' + Object.keys(cat).filter(function (k) { return cat[k].chem; }).map(function (k) { return k + '=[' + cat[k].chem.join(',') + ']'; }).join(' ') : ''));
          fs.mkdirSync(path.dirname(catPath), { recursive: true });
          fs.writeFileSync(catPath, JSON.stringify(cat));
          console.log('[evo-rarity] 进化稀有度目录写入 ' + n + ' 档 → ' + catPath);
          return cat;
        } catch (e) {
          console.error('[evo-rarity] 进化目录解析失败（保留已有 ' + Object.keys(prev).length + ' 档，不影响主线）:', (e && e.message) || e);
          return prev;
        }
      }
      const evoCat = await loadEvoCatalog();
      let evoAdded = 0;
      Object.keys(evoCat).forEach(function (k) {
        const e = evoCat[k];
        if (!e || seen[e.key]) return;
        seen[e.key] = { name: e.name, imagePath: e.imagePath, file: e.file, w: 500, src: 'evo' };
        evoAdded++;
      });
      const all = Object.keys(seen).map(k => seen[k]);
      if (!all.length) return st;
      const manPath = imgLib.rarityManifestPath(VER);
      let man = {};
      try { man = JSON.parse(fs.readFileSync(manPath, 'utf8')); } catch (e) { /* 首跑无清单 */ }
      const tasks = all.filter(r =>
        !man[r.file] || man[r.file].imagePath !== r.imagePath ||
        !fs.existsSync(path.join(IMG_DIR, r.file)));
      st.planned = tasks.length;
      st.skipped = all.length - tasks.length;
      if (tasks.length) {
        fs.mkdirSync(IMG_DIR, { recursive: true });
        const sink = new dl.ImgSink(page);
        const probeFile = path.join(IMG_DIR, '_probe_rarity.bin');
        const url0 = imgLib.raritySrcUrlOf(tasks[0].imagePath, tasks[0].w);
        let channel = await dl.probe(ctx, page, sink, url0, probeFile, UA);
        try { fs.unlinkSync(probeFile); } catch (e) { }
        if (!channel) {
          console.error('稀有度卡面下载通道不可用，跳过本次更新（数据同步不受影响）');
          st.failed = tasks.length;
          return st;
        }
        const order = channel === 'A' ? ['A', 'B', 'C'] : channel === 'B' ? ['B', 'C', 'A'] : ['C', 'B', 'A'];
        const pick = (ch, url, file, tmo) =>
          ch === 'A' ? dl.methodA(ctx, url, file, UA)
            : ch === 'B' ? dl.methodB(page, url, file)
              : sink.fetch(url, file, tmo);
        let cursor = 0;
        async function worker() {
          while (true) {
            const i = cursor++;
            if (i >= tasks.length) return;
            const r = tasks[i];
            const file = path.join(IMG_DIR, r.file);
            let ok = false, lastErr = null;
            for (const ch of order) {
              try { await pick(ch, imgLib.raritySrcUrlOf(r.imagePath, r.w), file, 60000); ok = true; break; }
              catch (e) { lastErr = e; }
            }
            if (ok) { st.done++; man[r.file] = { name: r.name, imagePath: r.imagePath }; }
            else {
              st.failed++;
              if (st.failed <= 5) console.log('[rarity] 下载失败', r.name, r.file, (lastErr && lastErr.message) || lastErr);
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, worker));
        fs.mkdirSync(path.dirname(manPath), { recursive: true });
        fs.writeFileSync(manPath, JSON.stringify(man));
      }
      console.log(`稀有度卡面: 共 ${all.length} 档(含进化专属 ${evoAdded}) | 待下载 ${st.planned} | 未变跳过 ${st.skipped} | 失败 ${st.failed}`);
    } catch (e) {
      // 稀有度卡面是纯增量装饰资源：任何失败都不允许拖垮每日数据同步
      console.error('稀有度卡面阶段失败（不影响主流程）:', (e && e.message) || e);
    }
    return st;
  }
  const rarityStats = await runRarityStage();

  return imgStats;
  }
  const imgStats = await runImageStage();

  const dump = {
    // R29k：mode 只在这一刻表示「本次是否真全量」。快照可用时 full 也走增量 ⇒ 必须报 incremental，
    // 否则 fetch_futgg 会按 full 成型全部 19,860 条（抓取省了、成型又全跑一遍，白费）。
    mode: fullFallback ? 'full' : 'incremental',
    ver: Number(VER),
    generatedAt: new Date().toISOString(),
    list: listRes.items,
    details: detRes.details,
    sigs: sigs,
    // 风格签名（2026-12-05）：eaId → hash，只含比赛风格+化学角色。
    // 传给 fetch_futgg 写进 snapshot.json 作下次增量基线。
    styleSigs: styleSigs,
    // 本次风格/角色发生变化的 eaId（首轮建基线时为空数组）。
    // 供 fetch_futgg 写 changes.json 的 styleChanged 计数 → 独立 workflow 据此打版本戳。
    styleChangedIds: styleChangedIds,
    newIds: newIds,
    changedIds: changedIds,
    removedIds: removedIds,
    meta: listRes.meta,
    pageSize: listRes.pageSize,
    totalPages: listRes.totalPages,
    count: listRes.count,
    detailFailed: detRes.failed,
    images: imgStats,
    // 全息卡（阶段 3.5 产出）：基础球员 eaId → { type, variantEaId, path }，供 fetch_futgg 离线回写。
    // holoComplete=false（有批次失败）时 fetch_futgg 一律不动库里的全息字段 —— 残缺结果不能当「不是全息」。
    holo: holoDump,
    holoComplete: holoComplete
  };
  fs.writeFileSync(OUT, JSON.stringify(dump));
  console.log('写入', OUT, '| 列表', dump.list.length, '| 详情', Object.keys(dump.details).length);
  await browser.close();
})().catch(e => { console.error('抓取失败:', e); process.exit(1); });

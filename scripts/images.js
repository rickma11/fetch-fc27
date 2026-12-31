// 球员图片的字段与命名约定（唯一来源）。
// 抓取（fetch_ci）、上传（upload_images）、小程序（utils/format.js）三处必须保持一致，
// 否则就会出现「传上去的文件名」和「小程序拼出来的路径」对不上的一类问题。
//
// 源：FC27 列表/详情接口给的是相对路径，如
//     2027/futgg-player-item-card/27-192563.<sha>.webp
//   全部挂在 game-assets.fut.gg 下（该 CDN 被 Cloudflare 挡，Node 直连 403，
//   必须在浏览器会话里下载）。
//
// 落云存储：fc27/images/<文件名>，文件名只由 eaId + 类型决定（确定性命名），
//   这样小程序端可以直接拼出 fileID，不需要查表。
const crypto = require('crypto');

const CDN = 'https://game-assets.fut.gg/';

// 图片体积控制：卡面原图是高清大图，直接下 10000 张会远超云存储免费额度。
// 走 fut.gg 自己的 Cloudflare Images 变换（站点本身就用它），压到展示需要的尺寸。
const TRANSFORM = 'cdn-cgi/image/quality=82,format=webp,width=500/';

// key      —— 内部类型名
// field    —— 接口返回的相对路径字段
// suffix   —— 云存储文件名后缀
const ALL_TYPES = [
  { key: 'portrait', field: 'imagePath', suffix: '.webp' },
  { key: 'card', field: 'cardImagePath', suffix: '_card.webp' },
  { key: 'simple', field: 'simpleCardImagePath', suffix: '_simple.webp' }
];

// ---- 全息卡官方卡面（2026-09-22 二次实锤）------------------------------------
// fut.gg 同一个球员有两套卡面，**按端点分叉**：
//   · 列表接口 cardImagePath      = 2027/futgg-player-item-card/…  fut.gg 自绘「平版」（一直存的）
//   · definition-data cardImagePath = 2027/player-item-card/…       EA 官方卡面
// 全息卡的官方面（金色签名体 + 镭射环）在**变体 item** 上，数据模型见 scripts/holo.js。
// fetch_ci.js 把该路径叠进临时字段 holoCardImagePath（与数据库同名字段），
// 再由本表把它下载成 `{基础球员 eaId}_holo.webp` —— 文件名刻意用**基础球员**的 eaId：
// 端上 utils/format.js#getImg(p,'holo') 就是按 p.eaId 拼的，变体 eaId 只用于取图、不参与命名。
// ⚠️ 刻意**不进 ALL_TYPES**：进了会让 activeTypes()（进而 imgSigOf）对所有球员多算一段，
//    全库签名集体变化 → 触发上万张图片重下。全息路径只在真有值时追加进签名（见 imgSigOf）。
const HOLO_TYPE = { key: 'holo', field: 'holoCardImagePath', suffix: '_holo.webp' };

// ---- 稀有度小卡面（筛选弹层用）----------------------------------------
// 每档稀有度自带一张官方小卡面（rarityImagePath，如 2027/rarities-level-3-large/0.<hash>.png），
// 每档一张、全库去重后只有几~几十张。走同样的 CDN 变换压成小图（展示宽度 ≤120rpx，240 足够 2x）。
// 云存储命名：fc{ver}/images/rarity_{内容hash前16位}.webp —— ⚠️ 键必须取 imagePath 文件名里
// EA 的内容 hash（EA 换图 = 换 hash = 换文件名，旧文件成孤儿可忽略）。**绝不能用 rarityId**：
// 金/银/铜共用同一个占位「Rare」rarity 对象（id 718），按 id 命名三档会挤进同一个文件。
// 同一 hash 键函数在 云函数 get_players/index.js#rarityFileKeyOf（建 roster 映射用）与
// utils/dataLoader.js（本地样本兜底）各有一份镜像，改动必须三处同步。
const RARITY_TRANSFORM = 'cdn-cgi/image/quality=85,format=webp,width=240/';
const RARITY_SUFFIX = '.webp';

// 基础三档（铜/银/金）在筛选弹层**不展示**小卡面（用户 2026-09-18 拍板：这三档不要图，
// 其余活动稀有度才有专属小卡面）。⚠️ 同步三处：本文件 + get_players/index.js + utils/dataLoader.js。
const RARITY_BASE_TIERS = []; // 现在所有档位（含铜/银/金）都出图；置空＝不排除任何档（2026-09-18 用户要求纳入基础三档）

function rarityFileKeyOf(imagePath) {
  const base = String(imagePath || '').split('/').pop();
  const m = /\.([0-9a-f]{16,})\./i.exec(base);
  return (m ? m[1] : '').slice(0, 16);
}
function rarityFileNameOf(imagePath) { return 'rarity_' + rarityFileKeyOf(imagePath) + RARITY_SUFFIX; }
// width 可选（默认 240 沿用名册筛选弹层口径）：进化专属稀有度底图在 240 宽下会截断，
// 由 fetch_ci 阶段 4b 的进化目录来源显式传 500。
function raritySrcUrlOf(imagePath, width) {
  var w = Number(width) > 0 ? Math.round(Number(width)) : 240;
  return CDN + 'cdn-cgi/image/quality=85,format=webp,width=' + w + '/' + String(imagePath || '');
}
function rarityManifestPath(ver) {
  return require('path').resolve(__dirname, '..', 'cloud-data', `fc${ver || 27}`, 'rarity_images.json');
}

// 可用 FC_IMG_TYPES=portrait,card 缩小范围（simple 简约卡目前小程序未展示）
function activeTypes() {
  const raw = String(process.env.FC_IMG_TYPES || '').trim();
  if (!raw) return ALL_TYPES.slice();
  const want = raw.split(',').map(s => s.trim()).filter(Boolean);
  const picked = ALL_TYPES.filter(t => want.indexOf(t.key) >= 0);
  return picked.length ? picked : ALL_TYPES.slice();
}

function typeByKey(key) {
  return ALL_TYPES.concat([HOLO_TYPE]).find(t => t.key === key) || null;
}

// 相对路径（接口原样返回），空表示该球员没有这种图
function relPathOf(item, type) {
  const t = typeof type === 'string' ? typeByKey(type) : type;
  if (!item || !t) return '';
  const v = item[t.field];
  return v ? String(v) : '';
}

// 实际下载地址：优先走 CDN 缩放，失败时可退回原图（raw: true）
function srcUrlOf(item, type, raw) {
  const rel = relPathOf(item, type);
  if (!rel) return '';
  return raw ? (CDN + rel) : (CDN + TRANSFORM + rel);
}

// 卡面内容签名（2026-11-27 增量签名图方案）：取 cardImagePath 文件名里的 EA 内容 hash 前 16 位。
// EA 换脸 = 换 hash ⇒ 签名变 ⇒ CI 只为这批人生成新的 {eaId}_card_{sig}.webp；
// 未变的人一个字节不动（旧图 _card.webp 保留不删，老版本小程序照常用）。
// 与 rarityFileKeyOf 同口径（都是从 URL 文件名里抠 hex），端上不重算、只读 CI 写进 DB 的 cardSig 字段。
function cardSigOf(item) {
  const p = (item && (item.cardImagePath || item.imagePath)) || '';
  return rarityFileKeyOf(p);   // 空路径 → ''（无签名的球员端上回落旧图）
}
function cardSigFileNameOf(eaId, sig) {
  return sig ? String(eaId) + '_card_' + sig + '.webp' : '';
}

// ---- 卡面签名清单（card_sigs.json）--------------------------------------------
// 2026-11-27：cardSig 原来只存在 players_fc27 文档里，但落库用 doc(id).set() **整文档覆盖**，
// 而 pickPlayer 只在「本次换脸触发重传」时才带 cardSig ⇒ 球员「评分变了但卡面没变」时，
// 文档被重写、cardSig 被抹掉 ⇒ 端上永久回落旧图（每周 full 模式全量覆盖 ⇒ 必然发生）。
//
// 修法：把「谁换过脸 + 当前签名」抽成**独立持久化真源** cloud-data/fc27/card_sigs.json
//   · fetch_ci 阶段 4 检出换脸 ⇒ 写入 pending（images_out/_card_sigs.json，随 images_out 被 gitignore）
//   · upload_images 上传成功 ⇒ 把 pending 合并进 card_sigs.json 并 commit（= 图确实在云端了）
//   · fetch_futgg 成型 ⇒ 从 card_sigs.json 取 cardSig 灌进球员文档
//     ⇒ 无论落库是增量还是 full 覆盖，cardSig 都不会丢。
//   · 端上只读 roster/DB 下发的 cardSig（不自己算），无签名则回落旧名 _card.webp。
const CARD_SIGS = (ver) => require('path').resolve(__dirname, '..', 'cloud-data', `fc${ver || 27}`, 'card_sigs.json');
const CARD_SIGS_PENDING = (ver) => require('path').resolve(__dirname, '..', 'images_out', '_card_sigs.json');

function readCardSigs(ver) {
  try {
    const j = JSON.parse(require('fs').readFileSync(CARD_SIGS(ver), 'utf8'));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch (e) { return {}; }
}

function writeCardSigs(ver, obj) {
  const p = CARD_SIGS(ver);
  require('fs').mkdirSync(require('path').dirname(p), { recursive: true });
  const out = {};
  Object.keys(obj).map(Number).filter(n => !isNaN(n)).sort((a, b) => a - b)
    .forEach(n => { out[n] = obj[n]; });
  require('fs').writeFileSync(p, JSON.stringify(out));
  return out;
}

// pending：本次 run 检出换脸、签名图已生成但**尚未确认上传成功**的签名。
// 图传成功后才由 upload_images 合并进 card_sigs.json（持久真源）。
function readCardSigsPending(ver) {
  try {
    const j = JSON.parse(require('fs').readFileSync(CARD_SIGS_PENDING(ver), 'utf8'));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch (e) { return {}; }
}

function writeCardSigsPending(ver, obj) {
  const p = CARD_SIGS_PENDING(ver);
  require('fs').mkdirSync(require('path').dirname(p), { recursive: true });
  require('fs').writeFileSync(p, JSON.stringify(obj));
  return obj;
}

function fileNameOf(eaId, type, item) {
  const t = typeof type === 'string' ? typeByKey(type) : type;
  let suffix = t ? t.suffix : '';
  // 会升级的稀有度：card 文件名按 overall 版本化（{eaId}_card_{ovr}.webp），
  // 升级即换新 fileID → 破微信 <image>/自定义缓存对同 fileID 的缓存；
  // 管线会额外上传同名 _card.webp 兜底（fetch_ci.js），旧版小程序/版本化文件缺失时回落。
  if (t && t.key === 'card' && item && isUpgradeRarity(item)) {
    const ovr = Number(item.overall);
    if (ovr > 0) suffix = '_card_' + ovr + '.webp';
  }
  return String(eaId) + suffix;
}

function cloudPathOf(fileName, ver) {
  return `fc${ver || 27}/images/${fileName}`;
}

// ---- 会升级的稀有度（动态卡）------------------------------------------------
// Showdown / Showdown Upgrade / Ones to Watch / Future Stars 等：满足条件后 OVR 会变化
// （如 Showdown 比赛结果、OTW 入选周黑、Future Stars 升级），fut.gg 在**同一** cardImagePath
// 下重渲染新评分卡面（URL 的内容 hash 不变）。
// 真实案例：eaId 50545314（Ruben Loftus-Cheek）Showdown 升级 83→84 后，端上两天仍显示旧 83 卡面（2026-11-04）。
// 根因①：管线 imgSigOf 旧版没把升级后 OVR 算进签名 → 签名不变 → 永不重传 → 云端停在旧脸。
// 根因②：微信 <image> 按 cloud:// fileID 缓存，同 fileID 换内容不会重新拉取 → 即便云端更新，端上仍旧。
// 修复（见 imgSigOf + fileNameOf）：① 签名并入 OVR（OVR 变化即触发重传）；② 文件名按 OVR 版本化
//       （{eaId}_card_{ovr}.webp，升级即换新 fileID → 破微信缓存）；③ 管线双传同名 _card.webp 兜底
//       （旧版小程序/版本化文件缺失时回落，绝不破图，见 fetch_ci.js）。
// 仅"会升级"的卡受影响，普卡签名/文件名逐字节不变（零 blast radius）。
// ⚠️ 新增会升级的活动卡时：把其英文稀有度名（小写）加入此集合；
//    端上 utils/format.js#UPGRADE_RARITY_NAMES、market_core.js#UPGRADE_RARITY_NAMES 同步。
const UPGRADE_RARITY_NAMES = new Set([
  'showdown', 'showdown upgrade', 'ones to watch', 'future stars'
]);
function isUpgradeRarity(item) {
  if (!item) return false;
  // ⚠️ 双源读取：管线抓的**列表**条目是扁平 rarityName 字符串（见 fetch_ci.js#runRarityStage
  //    等处的 it.rarityName 用法）；只有落库后的球员文档才是 rarity.name 对象。
  //    只读 rarity.name 会导致升级判定恒 false → 签名永不变化 → 卡面永不重传（11-04 实锤的根因）。
  const nm = item.rarityName != null ? item.rarityName : (item.rarity && item.rarity.name);
  return !!(nm && UPGRADE_RARITY_NAMES.has(String(nm).toLowerCase()));
}

// 图片签名：由「实际下载地址」算出。地址里含内容 hash，
// 所以 EA 换了卡面/换了尺寸参数都能被识别出来并触发重传。
// ⚠️ 全息官方面（holo）**只在真有值时**追加：否则给全库每个球员都多拼一段空值，
//    签名集体变化 → 触发上万张图片重下（完全没有必要）。非全息球员的签名逐字节不变。
function imgSigOf(item) {
  const parts = activeTypes().map(t => srcUrlOf(item, t, false) || '');
  const holo = srcUrlOf(item, HOLO_TYPE, false) || '';
  if (!parts.some(Boolean) && !holo) return '';
  let s = parts.join('|') + (holo ? '|H|' + holo : '');
  // 会升级的卡：评分变即触发卡面重传。overall 缺失则不加（回落普卡签名，避免误判）
  const ovr = Number(item && item.overall);
  if (isUpgradeRarity(item) && ovr > 0) s += '|OVR|' + ovr;
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

const MANIFEST = (ver) => require('path').resolve(__dirname, '..', 'cloud-data', `fc${ver || 27}`, 'images.json');

function readManifest(ver) {
  try {
    const j = JSON.parse(require('fs').readFileSync(MANIFEST(ver), 'utf8'));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch (e) { return {}; }
}

function writeManifest(ver, obj) {
  const p = MANIFEST(ver);
  require('fs').mkdirSync(require('path').dirname(p), { recursive: true });
  // 按 eaId 数值排序，保证 diff 稳定、不因抓取顺序产生噪音
  const out = {};
  Object.keys(obj).map(Number).filter(n => !isNaN(n)).sort((a, b) => a - b)
    .forEach(n => { out[n] = obj[n]; });
  require('fs').writeFileSync(p, JSON.stringify(out));
  return out;
}

module.exports = {
  CDN, TRANSFORM, ALL_TYPES, HOLO_TYPE,
  RARITY_TRANSFORM, RARITY_BASE_TIERS, rarityFileKeyOf, rarityFileNameOf, raritySrcUrlOf, rarityManifestPath,
  activeTypes, typeByKey, relPathOf, srcUrlOf, fileNameOf, cloudPathOf,
  imgSigOf, readManifest, writeManifest, isUpgradeRarity,
  cardSigOf, cardSigFileNameOf,
  readCardSigs, writeCardSigs, readCardSigsPending, writeCardSigsPending,
  CARD_SIGS, CARD_SIGS_PENDING
};

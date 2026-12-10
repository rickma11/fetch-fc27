// gen_card_pool —— 球星卡册卡池生成（2026-11-30）
//
// 直读云库 players_fc27（规则142：实时线上源，禁本地 cloud-data/fc27/*.json），
// 过滤 rarity.name ∉ {Silver,Bronze,Gold,Rare}，按全息状态分层，产出 card_pool.json 上云。
//   输出 { cards:[{eaId,rarity,overall,holographicType,createdAt,tier,name}], total, byTier }
//   tier: 1=普通特殊卡(非全息) / 2=基础传奇全息(pristine+Base Icon/Hero等) / 3=特殊活动全息(pristine其余)
//
// 🔴 卡池口径（2026-11-30 用户定稿 + 线上真源核实）：
//   用户规则＝「只有特殊稀有度和有全息卡的金卡，普通金银铜是没有的」。
//   ⚠️ 「Rare」必须剔除——它**不是**独立稀有度，而是 fut.gg 对**普通卡**的占位 rarityName：
//      sig.js 明确记载「fut.gg 把普通卡的 rarityName 一律写成 Rare（rarityId 718）」，
//      真实档位（金/银/铜）在顶层 quality 字段；FC27 官方亦已取消 Common/Rare 拆分。
//      故普通档全集 = {silver, bronze, gold, rare}，四者全剔除。
//   ⚠️ 「有全息卡的金卡」在本作**不存在**：fut.gg definition-data 真源全量核查 2566 张 Gold 卡，
//      itemVariants 中带 holographicType 的 = 0 张；对照组 50 张特殊稀有度卡 50/50 命中。
//      FC27 官方规则亦为「Holographic 只从 TOTW/Hero/ICON/Campaign 等**特殊**物品掉落」，
//      基础金卡永远没有全息版本。带全息的 Base Icon/Base Hero 本身即特殊稀有度，已被本口径收录。
//      ⇒ 本口径即「全部特殊稀有度卡（含全息形态）」，与用户规则完全等价。
// 上云走 gen_static_lists.js 的 publishObject（hash路径+meta+回读校验+清旧，规则99/100/116/129）。
// 用法：node scripts/gen_card_pool.js 27 [--no-upload]
'use strict';
process.chdir(require('path').resolve(__dirname));

const gen = require('./gen_static_lists.js');
// 🔴 国籍 → ISO 3166-1 alpha-2 国旗码映射（2026-12-10 开包演出 v4）
//   云库 players_fc27 实测 164 个国籍（直读线上，规则142）。
//   ⚠️ flagcdn 没有 ISO 3166-1 alpha-2，只有 alpha-3 / 特殊变体，
//      故本表为手写映射（164/164 零缺失，已与端上 i18n.js 的 NATION_ZH 词典交叉核对：
//      词典 170 条 ⊇ 这 164 国 ⇒ 国名中文端上直接用 nationZh()，无需再翻译）。
//   ⚠️ 「Netherlands Antilles」已于 2010 年解体 ⇒ 用后继国 Curaçao（cw）替代。
const NATION_ISO = require('./nation_iso.json');

const VER = process.argv[2] || '27';
const NO_UPLOAD = process.argv.indexOf('--no-upload') >= 0;
const COL = 'players_fc' + VER;
const PAGE = 1000;
// 普通档全集（金/银/铜 + Rare 占位名）—— 全部不入卡池
const BASE_RARITIES = ['silver', 'bronze', 'gold', 'rare'];
// 🔴 2026-12-11 白名单重写（用户定稿：「SR 只留基础传奇」）：
//   旧版 5 条 = ['base icon','base hero','champion intl icon','champ intl icon','thunderstruck icon']
//   ⇒ 云库实测（1091 张，直读 players_fc27）：
//      · 'champ intl icon' / 'champion intl icon' **命中 0 张 = 死规则**
//        （云库真实 rarity 名是全称 'Champion International Icon'，白名单写的是缩写 'intl'
//          ⇒ 子串匹配失败 ⇒ 这两条从未生效；本意应是「各种 Icon 都归 SR」但没实现）
//      · 'thunderstruck icon' 是**唯一一条活动卡**规则 ⇒ 把 Thunderstruck ICON 错拉进 SR，
//        造成「同族倒挂」：同活动的 Thunderstruck 本体（27 张全息）= SSR，
//        而 Thunderstruck ICON（18 张全息）= SR ⇒ 活动普通版比 Icon 版档位还高。
//   新版语义（2 条）：
//      · **SR  = 永久传奇**（Base Icon / Base Hero）
//      · **SSR = 限时活动**（Thunderstruck / Champion International Icon / PL Barclaysmen ICON / …）
//      · **R   = 非全息的特殊卡**
//   实测分档变化：R 769 / SR 179→**161** / SSR 143→**161**（SR 与 SSR 完全对称）。
//   只有 18 张卡改档（Thunderstruck ICON：Ronaldo 95 / Oliver Kahn 92 / Zlatan 92 / Mia Hamm 94 …）。
//   ⚠️ 改的是**数据层**：须重跑本脚本上云（端上 hash 内容寻址 ⇒ 自动重拉，无需发版）。
const L2_RARITIES = ['base icon', 'base hero'];
// 卡面 fileID 拼接（与端上 format.js 同源：cloud://env.bucket/fc{ver}/images/{eaId}_{suffix}.webp）
const CLOUD_ENV = 'cloud1-d5gq6q3np8708aeef';
const CLOUD_BUCKET = '636c-cloud1-d5gq6q3np8708aeef-1475854307';
const UPGRADE_RARITIES = ['showdown', 'showdown upgrade', 'ones to watch', 'future stars'];
function cardImg(p) {
  const ea = p.eaId;
  if (!ea) return '';
  const sig = p.cardSig;
  let name;
  if (p.holographicType) name = ea + '_holo.webp';                    // 全息卡用 holo 卡面
  else if (sig) name = ea + '_card_' + sig + '.webp';                 // 换脸签名
  else if (UPGRADE_RARITIES.indexOf(String((p.rarity && p.rarity.name) || '').toLowerCase()) >= 0 && Number(p.overall) > 0) {
    name = ea + '_card_' + Number(p.overall) + '.webp';               // 可升级卡按总评版本化
  } else name = ea + '_card.webp';
  return 'cloud://' + CLOUD_ENV + '.' + CLOUD_BUCKET + '/fc' + VER + '/images/' + name;
}

function tierOf(p) {
  const ht = p.holographicType;
  if (!ht || String(ht).toLowerCase() !== 'pristine') return 1;
  const rn = String((p.rarity && p.rarity.name) || '').toLowerCase();
  return L2_RARITIES.some(function (x) { return rn.indexOf(x) >= 0; }) ? 2 : 3;
}

(async () => {
  const app = gen.initCloud();
  const db = app.database();
  const proj = {
    eaId: true, commonName: true, name: true, overall: true, createdAt: true,
    holographicType: true, cardSig: true, 'rarity.name': true,
    // 🔴 开包演出 v4：国籍（英文原名）+ 位置缩写 ⇒ 端上要显示国旗段与位置段
    position: true, 'nation.name': true
  };

  let all = [], skip = 0;
  for (;;) {
    const r = await db.collection(COL).field(proj).skip(skip).limit(PAGE).get();
    const rows = r.data || [];
    rows.forEach(function (p) {
      const rn = String((p.rarity && p.rarity.name) || '');
      if (!rn || BASE_RARITIES.indexOf(rn.toLowerCase()) >= 0) return;
      const nation = String((p.nation && p.nation.name) || '');
      all.push({
        eaId: p.eaId,
        rarity: rn,
        overall: Number(p.overall) || 0,
        holographicType: p.holographicType || '',
        createdAt: p.createdAt || '',
        tier: tierOf(p),
        name: p.commonName || p.name || '',
        img: cardImg(p),
        // 🔴 开包演出 v4（2026-12-10）：国籍 / 国旗码 / 位置
        //   · nation = 英文原名（云库 nation.name）⇒ 端上用现成的 i18n.js#nationZh() 取中文
        //   · flag   = ISO 3166-1 alpha-2 国旗码 ⇒ 端上拼 cloud://…/fc{ver}/flags/<flag>.png
        //   · pos    = 位置缩写（云库 position 本身就是缩写：GK/CB/LB/RB/CDM/CM/CAM/LM/RM/LW/RW/ST）
        //   ⚠️ 找不到映射的国籍 ⇒ flag 留空，端上自动跳过国旗段（不显示占位图）
        nation: nation,
        flag: NATION_ISO[nation] || '',
        pos: String(p.position || '')
      });
    });
    skip += PAGE;
    if (rows.length < PAGE || skip > 30000) break;
  }

  const byTier = { '1': 0, '2': 0, '3': 0 };
  all.forEach(function (c) { byTier[c.tier]++; });
  // ⚠️ 载荷里**不能**放 generatedAt: Date.now() —— 那会让 hash 每次都变，
  //    CI 每天重发都 bump forceVersion → 所有客户端白下 246KB（内容其实没变）。
  //    hash 内容寻址的前提是「内容不变 ⇒ hash 不变」；生成时间在 meta 文档 ts/updatedAtCn 里。
  //    另：按 eaId 稳定排序 → 云库分页返回顺序波动也不会改 hash。
  all.sort(function (a, b) { return Number(a.eaId) - Number(b.eaId); });
  const payload = { cards: all, total: all.length, byTier: byTier };
  console.log('[card_pool] 云库 ' + COL + ' 特殊卡 ' + all.length + ' 张  L1=' + byTier[1] + ' L2=' + byTier[2] + ' L3=' + byTier[3]);

  if (NO_UPLOAD) { console.log('  （--no-upload，跳过上云）'); process.exit(0); }
  await gen.publishObject(app, 'card_pool', payload);
  console.log('[card_pool] 上云完成');
  process.exit(0);
})().catch(function (e) {
  console.error('[card_pool] ERR', (e && e.message) || e);
  process.exit(1);
});

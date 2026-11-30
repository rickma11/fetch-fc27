// gen_card_pool —— 球星卡册卡池生成（2026-11-30）
//
// 直读云库 players_fc27（规则142：实时线上源，禁本地 cloud-data/fc27/*.json），
// 过滤 rarity.name ∉ {Silver,Bronze,Gold}，按全息状态分层，产出 card_pool.json 上云。
//   输出 { cards:[{eaId,rarity,overall,holographicType,createdAt,tier,name}], total, byTier }
//   tier: 1=普通特殊卡(非全息,含Rare281) / 2=基础传奇全息(pristine+Base Icon/Hero等) / 3=特殊活动全息(pristine其余)
// 上云走 gen_static_lists.js 的 publishObject（hash路径+meta+回读校验+清旧，规则99/100/116/129）。
// 用法：node scripts/gen_card_pool.js 27 [--no-upload]
'use strict';
process.chdir(require('path').resolve(__dirname));

const gen = require('./gen_static_lists.js');

const VER = process.argv[2] || '27';
const NO_UPLOAD = process.argv.indexOf('--no-upload') >= 0;
const COL = 'players_fc' + VER;
const PAGE = 1000;
const BASE_RARITIES = ['silver', 'bronze', 'gold'];
const L2_RARITIES = ['base icon', 'base hero', 'champion intl icon', 'champ intl icon', 'thunderstruck icon'];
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
    holographicType: true, cardSig: true, 'rarity.name': true
  };

  let all = [], skip = 0;
  for (;;) {
    const r = await db.collection(COL).field(proj).skip(skip).limit(PAGE).get();
    const rows = r.data || [];
    rows.forEach(function (p) {
      const rn = String((p.rarity && p.rarity.name) || '');
      if (!rn || BASE_RARITIES.indexOf(rn.toLowerCase()) >= 0) return;
      all.push({
        eaId: p.eaId,
        rarity: rn,
        overall: Number(p.overall) || 0,
        holographicType: p.holographicType || '',
        createdAt: p.createdAt || '',
        tier: tierOf(p),
        name: p.commonName || p.name || '',
        img: cardImg(p)
      });
    });
    skip += PAGE;
    if (rows.length < PAGE || skip > 30000) break;
  }

  const byTier = { '1': 0, '2': 0, '3': 0 };
  all.forEach(function (c) { byTier[c.tier]++; });
  const payload = { cards: all, total: all.length, byTier: byTier, generatedAt: Date.now() };
  console.log('[card_pool] 云库 ' + COL + ' 特殊卡 ' + all.length + ' 张  L1=' + byTier[1] + ' L2=' + byTier[2] + ' L3=' + byTier[3]);

  if (NO_UPLOAD) { console.log('  （--no-upload，跳过上云）'); process.exit(0); }
  await gen.publishObject(app, 'card_pool', payload);
  console.log('[card_pool] 上云完成');
  process.exit(0);
})().catch(function (e) {
  console.error('[card_pool] ERR', (e && e.message) || e);
  process.exit(1);
});

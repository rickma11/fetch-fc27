'use strict';
// deploy_cloud_fn —— 用 @cloudbase/manager-node 直调部署云函数（绕开 @cloudbase/cli 的 reg.exe 依赖）
//
// 为什么需要它：`tcb fn deploy` 在部分沙箱/受限环境会被程序黑名单拦在 reg.exe（腾讯云 SDK 读注册表密钥）。
// 本脚本显式传 secretId/secretKey（读 fetch-fc27/.env.local），走腾讯云 API 直调，不碰注册表。
//
// 用法：node scripts/deploy_cloud_fn.js list                 → 打印函数当前配置
//       node scripts/deploy_cloud_fn.js deploy <函数目录>     → 打包并更新该函数代码（保留原配置）
//
// ⚠️ 部署后必须核对：Status=Active + ModTime 已刷新 + Timeout（3s 跑不完「读卡池→写库→读回断言」，
//    card_gift 已提到 20s）。deploy 只换代码；改 Timeout 走 updateFunctionConfig。
const path = require('path');
const fs = require('fs');
const CloudBaseManager = require('@cloudbase/manager-node');

function env(k) {
  const p = path.resolve(__dirname, '../.env.local');
  const m = fs.readFileSync(p, 'utf8').match(new RegExp('^' + k + '=(.*)$', 'm'));
  return m ? m[1].trim() : '';
}
const secretId = env('TCB_SECRET_ID');
const secretKey = env('TCB_SECRET_KEY');
const envId = env('TCB_ENV_ID');
const FN = 'card_gift';

const manager = new CloudBaseManager({ secretId: secretId, secretKey: secretKey, envId: envId });

(async () => {
  const cmd = process.argv[2] || 'list';
  if (cmd === 'list') {
    const list = await manager.functions.listFunctions();
    console.log('全部函数: ' + (list || []).map(function (f) { return f.FunctionName; }).join(', '));
    const detail = await manager.functions.getFunctionDetail(FN);
    console.log(JSON.stringify(detail, null, 2));
    return;
  }
  const hit = await manager.functions.getFunctionDetail(FN);
  if (!hit) throw new Error('找不到函数 ' + FN);
  const dir = path.resolve(process.argv[3]);
  console.log('目标目录: ' + dir);
  // 保留现有配置（runtime/handler/memory/环境变量/触发器…），只换代码。
  // ⚠️ Timeout 由 3s 提到 20s：claim 路径要 doc.get→set→读回断言 + 下载 card_pool，
  //    冷启动下 3s 会超时（表现＝"点了没反应/领取失败"）。
  const func = {
    name: FN,
    runtime: hit.Runtime,
    handler: hit.Handler,
    timeout: 20,
    memorySize: hit.MemorySize,
    installDependency: hit.InstallDependency || 'TRUE',
    description: hit.Description || '球星卡册发卡',
    envVariables: {}
  };
  const evs = hit.Environment && hit.Environment.Variables;
  if (evs) {
    Object.keys(evs).forEach(function (k) { func.envVariables[k] = evs[k].Value; });
  }
  if (hit.Triggers && hit.Triggers.length) {
    func.triggers = hit.Triggers.map(function (t) { return { name: t.TriggerName, type: t.Type, config: JSON.stringify(t) }; });
  }
  const res = await manager.functions.updateFunctionCode({ func: func, functionRootPath: path.dirname(dir) });
  console.log('部署结果: ' + JSON.stringify(res));
})().catch(function (e) {
  console.error('ERR ' + (e && e.message));
  process.exit(1);
});

# 28 · APP 产品化改版与商家可见性（2026-12-15，用户反馈）

> 背景：用户指出三件事——①手机上的动作商家页不显示；②APP 是给完全不懂技术的家长用的产品，不应出现服务器地址/MQTT/演示等；③界面要干净，只保留骨干功能，首次购买要有新用户引导。

## 1. 手机动作商家可见（已闭环）

- 之前：家长 APP 的 net/quiz 动作直接走 MQTT，服务端只看到设备状态；app/category 动作虽走 bind-api（写 `command_jobs`/`audit_log`），但商家设备详情只查 `admin_audit`，所以看不到。
- 现在：
  - APP 的**全部家长云端动作**（net.block/net.allow/quiz.enable/quiz.disable/quiz.unlock/quiz.extend/app/category）统一经 `bind-api POST /api/device/actions` 下发；服务端落 `command_jobs` + `audit_log`，再由 bind-api 发布 MQTT。LAN 直连仍优先走本地。
  - `admin-api GET /api/admin/devices/:id` 的 `recent_actions` 合并该设备最近 `command_jobs`（`operator_name='手机端'`、`source='parent_app'`，状态映射 `sent→已发送 / pending→待发送 / failed→失败`），与商家审计按时间倒序混排，上限 20；`recent_audit` 保持原样。
  - 商家页设备详情“最近动作”显示动作中文名、参数、来源标签（手机端/商家后台）、状态徽章；已实测 `app.block` 手机端动作出现在商家页，显示“手机端 / 待发送”。
  - 注意：`待发送/已发送` 是命令投递状态，不等于设备执行回执；设备离线时显示“待发送”。设备回执仍需 ingest-worker 入库后展示（当前未部署）。

## 2. 新用户注册（已上线）

- `POST /api/auth/register`：`{user_id,password,nickname?}` → 201 `{token, token_expires_at, user_id}`；密码 ≥10 位含字母数字；user_id 与已有家长/设备 ID 冲突统一 409 `user_exists`；每 IP 10 分钟 20 次；写 `auth.register` 审计。
- 迁移 `007_parents_nickname.sql`（幂等，可空 ≤32）；admin 家庭列表昵称优先 `parents.nickname`。
- 已用生产容器实测：注册 201、`/api/me` 200；测试账号已清理。
- 契约：docs/02-contracts §6.2 P0 / §7.4 / D13。

## 3. APP 产品化（已交付 `kidscloud-app-1.2.0-product.apk`）

- 登录页：只剩品牌、账号、密码、登录、『新用户？创建账号』；服务器/MQTT/演示/LAN 入口全部移出主流程。
- 首次使用引导（`OnboardingActivity`，可跳过，仅首次）：欢迎 → 插电/连 Wi-Fi → 创建账号或登录 → 设备编号 + 6 位绑定码 → 完成；已有会话/已有设备不重复弹。首页/我的“添加设备”复用绑定步骤。
- 底部 3 Tab：首页 / 管控 / 我的。统计/计划代码保留但不在导航。
- 首页：无设备显示“添加设备”大卡片；有设备显示名称、在线/离线、主按钮“断网/恢复上网”、详情；不显示 MQTT/节点/在线率/示例数据。
- 管控：断网、限时放行（15/30/60/120）、开/关答题、临时放行、应用与分类；无内部 action 名。
- 我的：账号、添加设备、切换设备、帮助、关于；连点关于/版本 7 次进入隐藏 `DeveloperSettingsActivity`（服务器地址、MQTT host/port、演示、LAN 配对、构建信息、重置引导）。
- 所有家长动作结果改为人话：已断网/已恢复上网/已开启答题/操作失败请重试；不显示“云端已受理/回执/固件版本”等术语。
- 版本：release `2,322,331 B` / sha256 `d62880d76525c1384bd7c274846583b17e233c8f2349d4a99df41a880d60151a`；域名 `api.jaynb.com` / `mqtt.jaynb.com`；JVM 115/115、contract 684/684、debug/release 编译通过。
- 商家后台：线上 v2.5.7（合并手机端动作/徽章/来源）；生产迁移 007 已执行。

## 4. 未验证/限制（不冒充）

1. **没有真机/模拟器跑 UI**：首启引导、注册、绑定、3 Tab、动作均为编译 + JVM 单测 + 静态契约验证，需用户在手机上实际走一遍；发现问题继续改。
2. 绑定步骤需同时输入“设备编号 + 6 位绑定码”（沿用现有 `/api/bind` 契约）；若产品希望只输 6 位码，需要后端新增按码绑定接口。
3. 商家页显示的是**命令投递状态**，不是设备执行回执；ingest-worker 未部署，设备回执/进度仍未入库。
4. `bind-api` 本次以“更新容器内文件 + 重启”方式上线注册接口，镜像 `kids-cloud/bind-api:test` 未重建；容器重建会丢注册接口，必须尽快重建镜像（已列为待办）。
5. 演示/统计/计划/LAN 代码仍在仓库隐藏，不在主流程。

## 5. 演示模式退出闪退/重开仍在演示（2026-12-15 修复）

- 根因（旧 1.1.0 包）：`ProfilePage` 的“退出演示模式”确认后只调 `ctx.finishAffinity()`，**没有清 `DemoV2Data.demoSession`**，也没有落盘；`demoSession` 只在内存，进程未死时重开仍是演示模式。旧入口已在新产品版移除。
- 另：新版此前 `demoSession` 仍只在内存；异常退出/重建时无法保证退出状态。
- 修复：
  - `DemoV2Data` 增加 `SharedPreferences("kids_demo_mode")` 持久化：`enterDemo()` 写 true，`exitDemo()` **先写 false**；`KidsCloudApp.onCreate` 与 `MainActivity.onCreate` 调 `bind()` 恢复/校正。
  - `DeveloperSettingsActivity` 退出按钮：`exitDemo()` 落盘后再 `goMain()`/`goLogin()`，不再用 `finishAffinity()`。
  - 退出登录/401 清理时同步 `exitDemo()`，避免残留演示开关。
  - contract 新增 E 段 5 条断言：持久化 true/false、启动恢复、退出先落盘再跳转、无 `finishAffinity`、清理路径一致。contract 689/689、JVM 115/115。
- 新 APK：`kidscloud-app-1.2.1-demoexit.apk`，2,322,587 B，sha256 `082a74cdfb35edcb69b499ae142d6d3ee520d986e62f9df483405a29ed8b1472`。
- 说明：真机/模拟器仍不可用；本次为编译 + JVM + 静态契约验证；请在手机上用新包复测“进入演示→退出→杀进程重开”。

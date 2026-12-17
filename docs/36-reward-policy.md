# 36 · 答题奖励策略：放行期间禁答 / 奖励递减

日期：2026-12-17

## 规则

新增 UCI `kids-remote.main.quiz_reward_mode`：

| 模式 | 行为 |
|---|---|
| `block`（默认） | 放行期间不能再答题；页面显示「正在放行中 + 剩余倒计时」，到期自动回到答题；到期后再通过 → 重新获得**完整基础时长**（如 30 分钟） |
| `halve` | 放行期间可以继续答题；首次通过 = 基础时长；本轮内再次提前通过 = 上次奖励的一半（秒级取整，最低 60 秒），**延长**当前放行时间；第 N 次奖励：30 → 15 → 7.5 → 3.75…分钟；当本轮累计奖励达到 2×基础时长后不再延长（`capped=true`）；放行到期后下一轮恢复完整基础时长 |

- 基础时长 = `quiz_unlock_minutes`（1–240，默认 30 由页面/配置决定）
- 家长/APP 手动 `quiz.unlock` 也记作“上一次奖励”：halve 模式下首次提前再答 = 手动放行时长的一半
- 状态持久化到 `state.json`：`reward_sec`（上次奖励秒数）、`reward_extra_sec`（本轮已发额外秒数）；`locked/answering/quiz_disable/到期` 自动清零
- 计费/判定全部在固件；前端只展示

## 接口（家长软件可调）

**本地管理台 API**

- `GET /cgi-bin/admin?op=quiz.get` → 增加 `reward_mode`、`reward_base_seconds`、`max_unlock_minutes`；`state` 含 `reward_sec/reward_extra_sec`
- `POST /cgi-bin/admin?op=quiz.set` → 新增 `reward_mode: "block" | "halve"`（可与 `unlock_minutes` 一起保存；非法返回 `invalid_reward_mode`）

**APP/云端动作（LAN `/cgi-bin/api?op=cmd` + MQTT 同款）**

```json
{"action":"quiz.policy.set","params":{"mode":"block","minutes":30}}
```

- `mode` 必填 `block|halve`；`minutes` 可选 1–240（基础奖励时长）
- 固件：`actions.d/quiz.policy.set.sh`；`validate.sh`/`lib.sh`/`config.cmd_whitelist`/`agent.sh`/`api`/`Makefile` 已登记
- 云端白名单：`bind-api/src/routes/actions.js`、`admin-api/src/policy.js`、`admin-api/src/routes/devices.js` 已加入 `quiz.policy.set`（生产云需重新部署后 APP 云端路径才生效）
- APK 1.1.2（vc4）：控制页「答题管理」新增两个按钮「放行中禁答」「可答·奖励减半」，点击后选择基础时长（15/30/60/120 分钟）→ `quickAction(..., "quiz.policy.set", minutes, mode)`，LAN 与云端自动路由

## 答题页

- `block`：GET `/cgi-bin/quiz` 返回 409 `{"ok":false,"code":"already_unlocked","expires_at":...}`；页面显示「正在放行中」+ 倒计时，到 0 自动重新请求，恢复答题与完整奖励
- `halve`：结果页显示「本次奖励 30 分钟 / 15 分钟 / 7.5 分钟…」；达到上限提示「本轮奖励已达上限」
- 旧版页面不识别 `already_unlocked` 会显示通用错误，升级固件即同步新页面

## 实测（VM，镜像 sha256 `d5fa20d8…`）

```
block: 首次通过 1800s -> 放行中 GET 409 already_unlocked -> 过期后 GET 恢复 fresh 1800 -> 再通过 1800s
quiz.policy.set（API cmd）halve 成功；非法 mode 1001
halve: 首次 1800s；提前再答 +900s；再答 +450s；state reward_sec=450 extra=1350
过期后恢复 fresh 1800；家长 quiz.unlock 30m 后首次提前再答 = 900s
RESULT pass=22 fail=0
```

截图：`build/out/showcase/portal-unlocked-block.png`（放行中不可答题页）

## 产物

- 固件（测试镜像）：`build/out/openwrt-24.10.5-x86-64-generic-squashfs-combined-efi.img.gz`，sha256 `d5fa20d8e4a512a79d6aeb3fedd3aac9118a07bdff838db2c0e05e440f920685`
- APK：`build/out/apk/kidscloud-app-1.1.2-reward-release.apk`（测试证书/测试域名），sha256 `82200b8d34d54cf7c2a07c77c8aacba3ead03973df33a8ae103987017b1923a8`

# 年级题库同步 v1（云端 → 路由器）

家长在 APP 里选孩子的年级，云端把年级下发给对应路由器；答题门户按这个年级出题，孩子自己不能改。

## 1. 原理（端到端）

```
家长 APP 选年级
   → 云端保存（孩子档案 / 设备绑定）
   → MQTT 发布 kids/{device_id}/cmd
        {"v":1,"id":"...","ts":...,"action":"quiz.grade.set",
         "params":{"grade":"g5"},"ttl":30}
   → 路由器 agent 校验（ts/ttl/白名单/年级格式）
   → 动作 quiz.grade.set 原子写 /etc/kids-remote/grades.map
   → 客户端打开门户时：IP → ARP → MAC → 年级 → 对应题库
```

年级文件持久化在 `/etc/kids-remote/grades.map`，重启、断网、sysupgrade 都保留，不需要重复下发。

## 2. 年级标识

| 标识 | 含义 |
|---|---|
| `g1`–`g6` | 小学一至六年级 |
| `g7`–`g9` | 初一至初三 |
| `g10`–`g12` | 高一至高三 |
| `guest` | 访客/成人，生活常识与安全题 |

APP 显示中文，MQTT 传 `gN`。

## 3. 指令与回执

整机默认年级（一台路由器一个孩子）：

```json
{"v":1,"id":"a1b2c3d4e5f60718","ts":1765600000,"ttl":30,
 "action":"quiz.grade.set","params":{"grade":"g5"}}
```

按设备绑定（家里多个孩子，各自手机/平板）：

```json
{"v":1,"id":"a1b2c3d4e5f60719","ts":1765600000,"ttl":30,
 "action":"quiz.grade.set","params":{"grade":"g3","mac":"aa:bb:cc:dd:ee:ff"}}
```

回执走 `kids/{device_id}/cmd/result`：

```json
{"v":1,"id":"a1b2c3d4e5f60718","device_id":"KIDS-TEST01","code":0,"msg":"ok",
 "ts":1765600001,"data":{}}
```

| code | 场景 |
|---|---|
| 0 | 写入成功 |
| 1001 | 年级或 MAC 格式非法，或缺 `grade` |
| 1006 | 动作被本地白名单过滤 |
| 1003 | 指令过期（时钟偏差/ttl） |

## 4. 路由器存储格式

`/etc/kids-remote/grades.map`（0600，每行 `<key> <grade>`）：

```
default g5
aa:bb:cc:dd:ee:ff g3
```

解析顺序（门户每次请求现算）：

1. `<客户端MAC>` 行；
2. `default` 行；
3. UCI `quiz_default_grade`（出厂 `g5`）。

题库文件：`/etc/kids-remote/banks/questions.<grade>.json`。该文件不存在时回退全局题库 `/etc/kids-remote/questions.json`，不会因为缺库拒绝服务。

## 5. 云端侧要做的（另一个 agent）

1. **数据**：孩子档案带 `grade`；设备绑定关系记录当前设备对应的孩子（或整机默认年级）。
2. **下发**：家长改年级后，向该设备的 `cmd` 主题发 `quiz.grade.set`。指令不 retained，离线时先排队。
3. **补发**：设备 `status` 变 `online:true` 时，如果云端记录的 `grade` 与上次下发不同，补发一次（路由器只存结果，不知道自己是否漏收）。
4. **校验**：`id` 8–64 位 hex/UUID；`ts` 用服务器时间；`ttl` 30 秒左右；payload ≤4096B。
5. **不要**把题库内容放在云端（儿童数据最小化），云端只存年级标识。

## 6. 本地验证（无云端）

1. VM 里起一个 broker（`mosquitto -p 1883`，测试不启用 TLS）。
2. 路由器 UCI 指向该 broker，`secret` 随便填（broker 未开认证时忽略）。
3. 发指令：

```bash
python3 tools/mock_cloud.py --host <broker-ip> --port 1883 \
  --device-id <id> --action quiz.grade.set --params '{"grade":"g3"}'
```

4. 看回执 `code=0`，然后在路由器上 `cat /etc/kids-remote/grades.map`。
5. 浏览器打开答题页，题目应来自 `questions.g3.json`（样例题库内容不同，可肉眼区分）。

## 7. 安全与限制

- 指令走既有校验：`ts` 偏差 ≤120s、`ttl` ≤300、动作白名单、参数 schema；年级、MAC 再做格式校验。
- `grades.map` 原子写（临时文件 + mv）、权限 600。
- 门户看不到答案；年级绑定只影响选题，不影响判定。
- 一个 MAC 只能有一个年级；云端改绑直接覆盖。
- 孩子换设备（MAC 变化）需要云端重新绑定，或退化为 `default`。

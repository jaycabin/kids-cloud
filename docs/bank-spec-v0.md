# 答题题库规范 v0.1

给题库制作方（另一个 agent）的交付标准。按本规范产出的 JSON 直接打进固件镜像，运行时不转换、不补字段。

## 1. 用途与位置

- 固件内置题库，供内网设备联网前的答题认证使用。
- 构建时打进 `/etc/kids-remote/questions.json`（权限 0600）。
- 运行时由门户读取；`answer` 只在服务端判题，绝不出现在页面或接口响应里。

## 2. 文件结构

单文件 JSON，UTF-8 编码，无 BOM。

```json
{
  "version": 1,
  "questions": [
    {
      "id": "q1001",
      "text": "我国现行宪法是哪一年颁布的？",
      "options": ["1954 年", "1978 年", "1982 年", "1999 年"],
      "answer": "C"
    }
  ]
}
```

## 3. 硬性约束（固件逐条校验，不满足整库拒用）

| 字段 | 约束 |
|---|---|
| 文件 | ≤ 65536 字节；UTF-8 无 BOM；单文件 |
| `version` | 必须为数字 `1` |
| `questions` | 数组，1–200 条 |
| `id` | 小写字母或数字，1–16 位，正则 `^[a-z0-9]{1,16}$`，全库唯一 |
| `text` | 1–600 字符，不得含 `\r` `\n`，不得为空 |
| `options` | 恰好 4 个字符串；每个 1–300 字符；不得含 `\r` `\n` |
| `answer` | 必须是 `"A"` `"B"` `"C"` `"D"` 之一，对应 `options[0..3]` |

额外字段（`explain`、`tags`、`difficulty` 等）当前固件忽略；可以保留，但不能替代上面任何一个字段。

## 4. 内容规则

- 中文为主，纯文本；禁止 HTML、Markdown、控制字符、emoji。
- 四个选项互不相同；题干和选项都要能独立看懂，不依赖图片、音频、外部链接。
- 答案分布均匀：A/B/C/D 各约 25%，不要大量集中在某一项。
- 不出个人隐私、单位内部信息、有争议或时效性过强的题。
- 一题只考一个点，题干尽量一句话。
- 建议难度分层：1 常识、2 中等、3 稍难；当前固件不按难度出题，分层只为后续扩展。

## 5. 数量与体积预算

- 当前固件上限：200 题、64KB。按平均每题 300–400 字节估算，200 题约 60–80KB，接近上限，建议 120–180 题留余量。
- 需要更多题量（500/1000+）时提前说，改固件常量 `QUIZ_MAX_BANK_BYTES` 与 `MAX_QUESTIONS`，两边同步版本号。
- 题库打进镜像，不占运行内存，体积只受镜像分区限制。

## 6. 交付与导入

交付：一个 `questions.json`，外加同目录一份 `questions.sha256`。

构建方导入：

1. 放到 `firmware/bank/questions.json`。
2. `python3 tools/validate_bank.py firmware/bank/questions.json` 必须输出 `OK`。
3. 构建脚本打进镜像，并把 UCI `kids-remote.main.quiz_bank_customized` 置为 `1`（固件门禁：未标记自定义的题库不放行）。

运行时替换（后续云端下发）：

```
uci set kids-remote.main.quiz_bank_customized=1
uci commit kids-remote
/etc/init.d/kids-remote restart
```

## 7. 校验命令

```bash
python3 tools/validate_bank.py firmware/bank/questions.json
# 输出: questions=180 bytes=52031 answers=A45/B46/C44/D45
# 退出码: 0 通过 / 1 失败 / 2 用法错误
```

校验器与本文件同仓库：`tools/validate_bank.py`。

## 8. 版本与变更

- `version` 字段固定为 `1`；结构变更升 `2`，固件同步升级。
- 题库内容每次更新建议在文件同级记录 `version` 时间戳（如 `2026-12-13`），随镜像发布记录在构建日志里。

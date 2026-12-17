# 38 · 难度递增：当天答得越多，题目越难

日期：2026-12-17

## 规则

- UCI：
  - `difficulty_escalation`：`1`（默认，开启）/ `0`（关闭，始终按年级正常难度）
  - `difficulty_max_boost`：`0–6`（默认 `4`），难度加成上限
- 计数：当天（设备本地日期 `YYYYMMDD`）**成功通过**的轮数 `count`；失败不计；次日自动从 0 开始
- 本轮难度加成 `boost = min(count, max_boost)`，保存在 `/etc/kids-remote/difficulty.state`（`day=`、`count=`，原子写，0600）
- 出题等级：`有效等级 = 年级等级 + boost`，封顶 12 级；同一批模板内数值范围随等级增大，跨档时切换到更难模板
  - 例：g5 正常（boost 0，5 级）→ 第 2 轮 boost 1（6 级，数字更大/混合运算更大）→ 第 3 轮 boost 2（7 级，进入初中档：负数、乘方、一元一次方程、几何角度等）→ 最多 +4 级
  - g8 正常 8 级 → boost 1 为 9 级（乘方强制 3 次、方程/百分比数值更大）→ boost 2 到 10 级…最多 12 级
- 只有成功通过才 +1；放行期间被 block 策略挡住不计数；家长手动 `quiz.unlock` 不计数
- 只在动态出题（`quiz_dynamic_mode=all`）时生效；静态题库模式不改变题目
- 管理台 API：
  - `quiz.get` 新增 `difficulty_escalation`、`difficulty_max_boost`、`difficulty_round_today`
  - `quiz.set` 接受 `difficulty_escalation: 0|1`、`difficulty_max_boost: 0..6`（非法 400 `invalid_difficulty_escalation` / `invalid_difficulty_max_boost`）
- 答题页 GET 响应增加 `difficulty_boost`、`difficulty_count`（不改变 UI 结构；家长 APP 后续可展示/配置）

## 生成器改动

- `genquiz.awk`：`-v boost=N`；`lv = 年级 + boost`（≤12）。18 个模板的数值范围随 `lv` 放大：
  - 加减乘除、混合运算、鸡兔同笼、数列、购物、图形、百分比、方程、平均数、年龄、行程、负数、乘方、分数、单位
- `genquiz.sh`：新增 `--boost 0..6` 参数
- 宿主侧抽样（seed=99）：
  - g5 boost0：18、22、25 的平均数；8+8×10；x−10=35；312÷8
  - g5 boost1：21、25、28 的平均数；9+9×11；x−11=39；378÷9
  - g8 boost0：9 的 2 次方；汽车行程；三个数平均数
  - g8 boost1：9×9×9；原价 250 降价 70%；解方程 9x=27 等更难模板/更大数值
- 全组合回归：g1/g3/g5/g8/guest × boost 0/1/2/4/6 均输出合法 JSON、5 题、每题 4 个互不相同选项、答案 A–D

## VM 实测（固件 sha256 `f0eda84d9d9636d6bbe0b8e01c7eb9eac84112fbf89012a3849116b1eb9affee`）

RESULT pass=24 fail=0：初始 boost 0/count 0 → 通过后 count=1 → 过期后依次 boost 1/2/3/4，第 6 轮仍封顶 4（count 继续累计）；关闭递增后 boost 0 且不写 difficulty.state；非法 escalation/max_boost 均 400。

## 未做

- APP 端暂未加“难度递增”开关 UI（管理台/API 可设）
- “同一天”按设备本地日期；孩子换设备/改日期不在本功能范围

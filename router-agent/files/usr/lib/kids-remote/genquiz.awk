# genquiz.awk — 答题门户动态出题引擎（随路由器离线运行，不依赖任何外部 API）
# 用法：awk -v grade=g5 -v count=5 -v prefix=d1a2b3c4 -v seed=12345 -f genquiz.awk
# 输出：{"version":1,"questions":[{"id":"<prefix>q1","text":"...","options":[4个互不相同的选项],"answer":"A"}]}
# 规则：每一题都现场选模板、随机取数、计算答案并生成干扰项；选项顺序每题随机。
# 年级：g1-g2 低年级；g3-g4 中年级；g5-g6 高年级；g7-g12 初中/进阶；guest 按 g5。

function ri(a, b) { return a + int(rand() * (b - a + 1)) }
function chance(p) { return rand() < p }
function fmt(x) { return sprintf("%d", x) }

function shuffle_opts(   i, j, t) {
  for (i = 4; i > 1; i--) { j = 1 + int(rand() * i); t = OPT[i]; OPT[i] = OPT[j]; OPT[j] = t }
}

function finish(text, ans, c1, c2, c3,    i, k, n, dup, cand, idx, letter, tries) {
  ans = "" ans
  n = 1; OPT[1] = ans
  CANDS[1] = "" c1; CANDS[2] = "" c2; CANDS[3] = "" c3
  for (i = 1; i <= 3 && n < 4; i++) {
    cand = CANDS[i]; if (cand == "") continue
    if (cand == ans) continue
    dup = 0; for (k = 1; k <= n; k++) if (OPT[k] == cand) dup = 1
    if (!dup) { n++; OPT[n] = cand }
  }
  tries = 1
  while (n < 4) {
    if (ans ~ /^-?[0-9]+$/) cand = (ans + 0) + tries
    else cand = ans "-" tries
    tries++
    if (cand == ans) continue
    dup = 0; for (k = 1; k <= n; k++) if (OPT[k] == cand) dup = 1
    if (!dup) { n++; OPT[n] = cand }
  }
  shuffle_opts()
  idx = 1; for (i = 1; i <= 4; i++) if (OPT[i] == ans) idx = i
  letter = substr("ABCD", idx, 1)
  qno++
  printf "%s{\"id\":\"%sq%d\",\"text\":\"%s\",\"options\":[\"%s\",\"%s\",\"%s\",\"%s\"],\"answer\":\"%s\"}", (qno > 1 ? "," : ""), prefix, qno, text, OPT[1], OPT[2], OPT[3], OPT[4], letter
}

# ---------- 基础四则 ----------
function gen_add(lv,    a, b, ans, v) {
  if (lv <= 2) { a = ri(10 + lv * 5, 20 + lv * 25); b = ri(2 + lv * 2, 10 + lv * 10) }
  else if (lv <= 4) { a = ri(100 + lv * 20, 300 + lv * 100); b = ri(20 + lv * 10, 80 + lv * 50) }
  else if (lv <= 6) { a = ri(500 + lv * 100, 1500 + lv * 600); b = ri(100 + lv * 40, 300 + lv * 250) }
  else { a = ri(1000 + lv * 200, 3000 + lv * 500); b = ri(500 + lv * 80, 1500 + lv * 300) }
  ans = a + b; v = ri(0, 2)
  if (v == 0) finish(a " + " b " = ?", ans, ans + 1, ans - 1, ans + 10)
  else if (v == 1) finish("计算：" a " + " b, ans, ans - 10, ans + 10, ans + 2)
  else finish("小明有 " a " 颗糖，妈妈又给了他 " b " 颗，现在一共有多少颗？", ans, ans - 1, ans + 2, ans - 10)
}

function gen_sub(lv,    a, b, ans, v) {
  if (lv <= 2) { a = ri(20 + lv * 8, 50 + lv * 25); b = ri(2 + lv * 2, a - 1) }
  else if (lv <= 4) { a = ri(200 + lv * 40, 500 + lv * 120); b = ri(20 + lv * 10, a - 30) }
  else if (lv <= 6) { a = ri(1200 + lv * 200, 4000 + lv * 800); b = ri(100 + lv * 40, a - 100) }
  else { a = ri(2000 + lv * 300, 6000 + lv * 900); b = ri(500 + lv * 80, a - 200) }
  ans = a - b; v = ri(0, 2)
  if (v == 0) finish(a " - " b " = ?", ans, ans + 1, ans - 1, ans + 10)
  else if (v == 1) finish("计算：" a " − " b, ans - 10, ans + 10, ans + 1)
  else finish("书架上有 " a " 本书，借走 " b " 本，还剩多少本？", ans, ans + 1, ans - 1, ans + 10)
}

function gen_mul(lv,    a, b, ans, v, bad) {
  if (lv <= 2) { a = ri(2, 3 + lv * 2); b = ri(2, 3 + lv * 2); if (a > 9) a = 9; if (b > 9) b = 9 }
  else if (lv <= 4) { a = ri(10 + lv * 2, 14 + lv * 4); b = ri(2 + lv, 4 + lv * 2) }
  else if (lv <= 6) { a = ri(10 + lv * 2, 18 + lv * 5); b = ri(10 + lv, 11 + lv * 3) }
  else { a = ri(2 + lv, 4 + lv); b = ri(10 + lv * 2, 15 + lv * 4) }
  ans = a * b; bad = (a + 1) * b; v = ri(0, 2)
  if (v == 0) finish(a " × " b " = ?", ans, ans + a, bad, ans - b)
  else if (v == 1) finish("计算：" a " × " b, ans, bad, ans - a, ans + 10)
  else finish("每盒有 " a " 个苹果，" b " 盒一共有多少个？", ans, ans + b, bad, ans - 1)
}

function gen_div(lv,    b, c, a, ans, v) {
  if (lv <= 2) { b = ri(2, 2 + lv); if (b > 9) b = 9; c = ri(2 + lv, 4 + lv * 3) }
  else if (lv <= 4) { b = ri(3 + lv - 3, 4 + lv); c = ri(3 + lv, 8 + lv * 3) }
  else if (lv <= 6) { b = ri(4 + lv - 3, 6 + lv); c = ri(8 + lv, 20 + lv * 4) }
  else { b = ri(5 + lv - 4, 8 + lv); c = ri(10 + lv, 20 + lv * 3) }
  a = b * c; ans = c; v = ri(0, 2)
  if (v == 0) finish(a " ÷ " b " = ?", ans, ans + 1, ans - 1, ans + 2)
  else if (v == 1) finish("把 " a " 个苹果平均分给 " b " 个小朋友，每人分到几个？", ans, ans - 1, ans + 2, ans + 5)
  else finish(a " 个皮球，每 " b " 个装一盒，可以装多少盒？", ans, ans + 1, ans - 2, ans + 3)
}

function gen_mixed(lv,    a, b, c, ans, v) {
  if (lv <= 4) { a = ri(2 + lv, 6 + lv * 2); b = ri(2 + lv, 5 + lv * 2); c = ri(2 + lv, 5 + lv * 2) }
  else { a = ri(lv, lv * 2 + 2); b = ri(lv, lv * 2); c = ri(2 + lv, 4 + lv * 2) }
  v = ri(0, 1)
  if (v == 0) { ans = a + b * c; finish("计算：" a " + " b " × " c, ans, ans + b, ans + c, ans - 1) }
  else { ans = (a + b) * c; finish("计算：(" a " + " b ") × " c, ans, ans + c, a + b * c, ans - c) }
}

# ---------- 应用/思维 ----------
function gen_legs(lv,    heads, rabbits, chickens, legs, ans, ask, v) {
  heads = ri(5 + lv, 9 + lv * 2)
  rabbits = ri(1, heads - 1); chickens = heads - rabbits
  legs = 2 * chickens + 4 * rabbits
  ask = ri(0, 1)
  if (ask == 0) { ans = rabbits; v = ri(0, 1)
    if (v == 0) finish("笼子里有鸡和兔共 " heads " 只，一共有 " legs " 条腿，兔有多少只？", ans, ans + 1, ans - 1, chickens)
    else finish("鸡兔同笼：" heads " 个头，" legs " 只脚，其中兔子有几只？", ans, ans - 1, ans + 2, chickens)
  } else { ans = chickens
    finish("笼子里有鸡和兔共 " heads " 只，一共有 " legs " 条腿，鸡有多少只？", ans, ans + 1, ans - 1, rabbits)
  }
}

function gen_seq(lv,    a, d, b, c, e, ans, v) {
  a = ri(1, 6 + lv); d = ri(2 + int(lv / 2), 5 + lv)
  if (lv > 6) { a = ri(-5, 2 + lv); d = ri(3 + int(lv / 3), 7 + lv) }
  b = a + d; c = b + d; e = c + d; ans = e + d
  if (chance(0.5)) finish("找规律填数：" a ", " b ", " c ", " e ", ?", ans, ans + d, ans - 1, ans + 1)
  else finish("观察规律：" a "，" b "，" c "，" e "，下一个数是多少？", ans, ans - d, ans + 2, ans + d)
}

function gen_money(lv,    a, b, n, m, ans, v) {
  a = ri(2, 5 + lv); b = ri(3, 8 + lv * 2); n = ri(2, 3 + lv); m = ri(2, 2 + lv)
  v = ri(0, 1)
  if (v == 0) { ans = a * n + b * m; finish("一支笔 " a " 元，一个本子 " b " 元。买 " n " 支笔和 " m " 个本子一共需要多少元？", ans, a * n, b * m, ans + 1) }
  else { ans = a * n; finish("笔记本每本 " a " 元，买 " n " 本需要多少元？", ans, ans + a, ans - 1, ans + 10) }
}

function gen_rect(lv,    l, w, ans, v) {
  l = ri(4 + lv, 12 + lv * 2); w = ri(2, l - 1); v = ri(0, 2)
  if (v == 0) { ans = l * w; finish("一个长方形长 " l " 厘米、宽 " w " 厘米，它的面积是多少平方厘米？", ans, l + w, ans + l, ans - 2) }
  else if (v == 1) { ans = 2 * (l + w); finish("一个长方形长 " l " 厘米、宽 " w " 厘米，它的周长是多少厘米？", ans, l + w, ans - 2, ans + 4) }
  else { ans = l * l; finish("一个正方形的边长是 " l " 厘米，它的面积是多少平方厘米？", ans, l * 4, ans + l, ans - 1) }
}

function gen_percent(lv,    price, zhe, ans, v, num, p) {
  v = ri(0, 2)
  if (v == 0) { price = ri(2 + lv, 8 + lv * 4) * 10; zhe = ri(5, 9); ans = price * zhe / 10; finish("一件商品原价 " price " 元，打 " zhe " 折后售价是多少元？", ans, price, ans + 10, ans - 10) }
  else if (v == 1) { price = ri(2 + lv, 8 + lv * 4) * 10; p = 7; ans = price - price * p / 10; finish("一件商品原价 " price " 元，降价 " (p * 10) "% 后是多少元？", ans, price - price / 10, ans + 10, ans - 10) }
  else { num = ri(2 + lv, 10 + lv * 3) * 10; p = ri(1, 9) * 10; ans = num * 100 / p; finish("一个数的 " p "% 是 " num "，这个数是多少？", ans, num, ans + 10, ans - 10) }
}

function gen_fraction(lv,    b, num, ans, q, v) {
  b = ri(2, 3 + int(lv / 2)); num = ri(2, 5 + lv) * b; v = ri(0, 1)
  if (v == 0) { ans = num * b; finish("一个数的 1/" b " 是 " num "，这个数是多少？", ans, ans + b, ans - b, ans + 1) }
  else { q = num / b; finish("把 " num " 平均分成 " b " 份，其中 1 份是多少？", q, q + 1, q - 1, q * b) }
}

function gen_equation(lv,    a, x, b, c, ans, v) {
  if (lv <= 6) {
    v = ri(0, 2)
    if (v == 0) { a = ri(2, 8 + lv * 3); x = ri(2, 10 + lv * 4); b = a + x; finish("解方程：x + " a " = " b "，x = ?", x, x + 1, x - 1, b) }
    else if (v == 1) { a = ri(2, 6 + lv * 2); b = ri(2, 15 + lv * 4); x = a + b; finish("解方程：x − " a " = " b "，x = ?", x, x - 1, x + 1, b - a) }
    else { a = ri(2, 3 + lv); x = ri(2, 5 + lv * 2); b = a * x; finish("解方程：" a "x = " b "，x = ?", x, x + 1, x - 1, b) }
  } else {
    v = ri(0, 2)
    if (v == 0) { a = ri(2, 3 + lv); x = ri(2, 5 + lv); b = ri(1, 10 + lv * 2); c = a * x + b; finish("解方程：" a "x + " b " = " c "，x = ?", x, x + 1, x - 1, (c - a) / a + 2) }
    else if (v == 1) { a = ri(2, 2 + lv); x = ri(2, 5 + lv); b = ri(1, 10 + lv * 2); c = a * x - b; finish("解方程：" a "x − " b " = " c "，x = ?", x, x + 1, x - 1, c + b) }
    else { a = ri(3, 3 + lv); x = ri(2, 3 + lv); b = a * x; finish("解方程：" a "x = " b "，x = ?", x, x + 1, x - 1, b + a) }
  }
}

function gen_average(lv,    base, a, b, c) {
  base = ri(6 + lv * 2, 15 + lv * 5); a = base - ri(1, 4); b = base; c = base + ri(1, 4)
  finish(a "、" b "、" c " 三个数的平均数是多少？", base, base + 1, base - 1, base + 2)
}

function gen_age(lv,    dad, kid, k, ans, v) {
  dad = ri(30 + lv, 42 + lv * 2); kid = ri(4 + lv, 9 + lv); k = ri(2, 3 + lv); v = ri(0, 1)
  if (v == 0) { ans = dad - kid; finish("今年爸爸 " dad " 岁，小明 " kid " 岁，" k " 年后爸爸比小明大多少岁？", ans, ans + k, ans - 1, ans + 1) }
  else { ans = kid + k; finish("今年小明 " kid " 岁，" k " 年后小明多少岁？", ans, ans - 1, ans + 1, kid * k) }
}

function gen_speed(lv,    v, t, dist, ans) {
  v = ri(20 + lv * 4, 50 + lv * 8); t = ri(2, 3 + lv); dist = v * t
  if (chance(0.5)) finish("一辆汽车每小时行驶 " v " 千米，" t " 小时行驶多少千米？", dist, dist + v, dist - v, dist + 10)
  else finish("一辆汽车 " t " 小时行驶了 " dist " 千米，平均每小时行驶多少千米？", v, v + 10, v - 5, dist / t + v)
}

function gen_angle(lv,    a, b, ans, v) {
  v = ri(0, 2)
  if (v == 0) { a = ri(30, 75); b = ri(30, 75); ans = 180 - a - b; finish("三角形中两个内角分别是 " a "° 和 " b "°，第三个内角是多少度？", ans, ans + 5, ans - 5, ans + 10) }
  else if (v == 1) { a = ri(20, 70); ans = 90 - a; finish("直角三角形的一个锐角是 " a "°，另一个锐角是多少度？", ans, ans + 5, ans - 5, 180 - a) }
  else { a = ri(15, 40) * 2; ans = (180 - a) / 2; finish("一个等腰三角形的顶角是 " a "°，它的一个底角是多少度？", ans, ans + 5, ans - 5, 180 - a) }
}

function gen_neg(lv,    a, b, ans, v) {
  v = ri(0, 2)
  if (v == 0) { a = ri(-(8 + lv * 4), -(3 + lv)); b = ri(4 + lv, 15 + lv * 3); ans = a + b; finish("计算：" a " + " b, ans, ans + 1, ans - 1, -(a + b)) }
  else if (v == 1) { a = ri(-(5 + lv * 2), -(2 + lv)); b = ri(3 + lv, 4 + lv * 3); ans = a * b; finish("计算：(" a ") × " b, ans, ans + a, ans - a, -ans) }
  else { a = ri(-(3 + lv * 2), 3 + lv * 2); b = ri(2, 3 + lv); ans = a * b; finish("计算：" a " × " b, ans, ans + a, ans - b, ans + b) }
}

function gen_power(lv,    base, pw, ans, i, v) {
  pw = (lv >= 9 ? 3 : ri(2, 3)); base = ri(2 + int(lv / 3), 5 + lv); ans = 1; for (i = 0; i < pw; i++) ans = ans * base
  v = ri(0, 1)
  if (v == 0) finish("计算：" base " 的 " pw " 次方（" base "^" pw "）", ans, base * pw, ans + base, ans - base)
  else if (pw == 2) finish("一个正方形的边长是 " base "，它的面积是多少？", ans, base * 4, ans + base, ans - 1)
  else finish("计算：" base " × " base " × " base, ans, base * pw, ans - base, ans + 1)
}

function gen_time(lv,    h1, m1, h2, m2, ans, v) {
  h1 = ri(7, 19); m1 = ri(0, 11) * 5; h2 = h1 + ri(1, 4); m2 = ri(0, 11) * 5; ans = (h2 * 60 + m2) - (h1 * 60 + m1)
  if (chance(0.5)) finish("一场电影 " h1 ":" sprintf("%02d", m1) " 开始，" h2 ":" sprintf("%02d", m2) " 结束，一共放映了多少分钟？", ans, ans + 5, ans - 5, ans + 10)
  else finish("从 " h1 ":" sprintf("%02d", m1) " 到 " h2 ":" sprintf("%02d", m2) " 经过了多少分钟？", ans, ans + 10, ans - 10, ans + 1)
}

function gen_unit(lv,    n, kind, ans, v) {
  kind = ri(1, 4); n = ri(2, 4 + lv * 2)
  if (kind == 1) { ans = n * 100; finish(n " 米 = ? 厘米", ans, ans + 10, ans - 100, n * 10) }
  else if (kind == 2) { ans = n * 1000; finish(n " 千克 = ? 克", ans, ans + 100, n * 100, ans - 1000) }
  else if (kind == 3) { ans = n * 60; finish(n " 小时 = ? 分钟", ans, ans + 10, n * 30, ans - 60) }
  else { ans = n * 60; finish(n " 分钟 = ? 秒", ans, ans + 10, ans - 60, n * 30) }
}

function gen_low(lv,    t) {
  t = ri(1, 6)
  if (t == 1) gen_add(lv)
  else if (t == 2) gen_sub(lv)
  else if (t == 3) gen_mul(lv)
  else if (t == 4) gen_div(lv)
  else if (t == 5) gen_seq(lv)
  else gen_unit(lv)
}

function gen_mid(lv,    t) {
  t = ri(1, 10)
  if (t == 1) gen_add(lv)
  else if (t == 2) gen_sub(lv)
  else if (t == 3) gen_mul(lv)
  else if (t == 4) gen_div(lv)
  else if (t == 5) gen_mixed(lv)
  else if (t == 6) gen_legs(lv)
  else if (t == 7) gen_money(lv)
  else if (t == 8) gen_rect(lv)
  else if (t == 9) gen_unit(lv)
  else gen_time(lv)
}

function gen_upper(lv,    t) {
  t = ri(1, 12)
  if (t == 1) gen_mul(lv)
  else if (t == 2) gen_div(lv)
  else if (t == 3) gen_mixed(lv)
  else if (t == 4) gen_fraction(lv)
  else if (t == 5) gen_percent(lv)
  else if (t == 6) gen_equation(lv)
  else if (t == 7) gen_average(lv)
  else if (t == 8) gen_age(lv)
  else if (t == 9) gen_rect(lv)
  else if (t == 10) gen_speed(lv)
  else if (t == 11) gen_money(lv)
  else gen_time(lv)
}

function gen_junior(lv,    t) {
  t = ri(1, 11)
  if (t == 1) gen_neg(lv)
  else if (t == 2) gen_power(lv)
  else if (t == 3) gen_equation(lv)
  else if (t == 4) gen_percent(lv)
  else if (t == 5) gen_fraction(lv)
  else if (t == 6) gen_angle(lv)
  else if (t == 7) gen_speed(lv)
  else if (t == 8) gen_average(lv)
  else if (t == 9) gen_age(lv)
  else if (t == 10) gen_seq(lv)
  else gen_rect(lv)
}

BEGIN {
  srand(seed + 0)
  boost = boost + 0
  g = grade; sub(/^g/, "", g)
  if (g !~ /^[0-9]+$/) g = 5
  lv = (g + 0) + boost
  if (lv < 1) lv = 5
  if (lv > 12) lv = 12
  qno = 0
  print "{\"version\":1,\"questions\":["
  for (qi = 1; qi <= count; qi++) {
    if (lv <= 2) gen_low(lv)
    else if (lv <= 4) gen_mid(lv)
    else if (lv <= 6) gen_upper(lv)
    else gen_junior(lv)
  }
  print "]}"
}

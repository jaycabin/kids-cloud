#!/usr/bin/env node
/**
 * 题库生成器（离线模板 / 可选 LLM）
 *
 * 用法：
 *   node router-agent/tools/generate-bank.mjs --grade g5 --count 60 --subject mixed --out g5.json
 *   LLM_BASE_URL=https://api.deepseek.com LLM_API_KEY=sk-... LLM_MODEL=deepseek-chat \
 *     node router-agent/tools/generate-bank.mjs --grade g5 --count 60 --subject mixed --llm --out g5.json
 *
 * 输出符合 docs/bank-spec-v0.md 的 {version:1, questions:[...]}；答案均衡 A/B/C/D。
 */
import { writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
function arg(name, def = '') {
  const i = argv.indexOf('--' + name)
  return i >= 0 ? argv[i + 1] : def
}
const GRADE = arg('grade', 'g5')
const COUNT = Math.min(500, Math.max(1, Number(arg('count', '60'))))
const SUBJECT = arg('subject', 'mixed')
const OUT = arg('out', `questions.${GRADE}.json`)
const USE_LLM = argv.includes('--llm')

function rng(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = rng([...GRADE].reduce((s, c) => s + c.charCodeAt(0), 7))
const pick = (arr) => arr[Math.floor(rand() * arr.length)]
const shuffle = (arr) => arr.map((v) => [rand(), v]).sort((a, b) => a[0] - b[0]).map((x) => x[1])

function uniqueOpts(ans, cands) {
  const set = new Set([String(ans)])
  for (const c of cands) {
    if (set.size >= 4) break
    const v = String(c)
    if (v !== String(ans)) set.add(v)
  }
  let k = 1
  while (set.size < 4) { set.add(String(ans) + '.' + k); k += 1 }
  return shuffle([...set])
}

function buildMath(n) {
  const out = []
  for (let i = 0; i < n; i += 1) {
    const kind = Math.floor(rand() * 5)
    if (kind === 0) {
      const a = 2 + Math.floor(rand() * 18); const b = 2 + Math.floor(rand() * 9)
      const ans = a * b
      const opts = uniqueOpts(ans, [ans + 1, ans + 2, ans + 3, ans * 2])
      out.push({ q: `${a} × ${b} = ?`, opts, a: String(ans) })
    } else if (kind === 1) {
      const b = 2 + Math.floor(rand() * 9); const ans = 2 + Math.floor(rand() * 9); const a = b * ans
      const opts = uniqueOpts(ans, [ans + 1, ans + 2, Math.max(1, ans - 1), ans * 2])
      out.push({ q: `${a} ÷ ${b} = ?`, opts, a: String(ans) })
    } else if (kind === 2) {
      const a = 10 + Math.floor(rand() * 90); const b = 10 + Math.floor(rand() * 90)
      const ans = a + b
      const opts = uniqueOpts(ans, [ans + 1, ans + 10, ans + 100, Math.max(1, ans - 1)])
      out.push({ q: `${a} + ${b} = ?`, opts, a: String(ans) })
    } else if (kind === 3) {
      const a = 20 + Math.floor(rand() * 80); const b = 1 + Math.floor(rand() * 19)
      const ans = a - b
      const opts = uniqueOpts(ans, [ans + 1, ans + b, Math.max(1, ans - 1), ans + 10])
      out.push({ q: `${a} - ${b} = ?`, opts, a: String(ans) })
    } else {
      const len = 1 + Math.floor(rand() * 9); const w = 1 + Math.floor(rand() * 9)
      const ans = len * w
      const opts = uniqueOpts(ans, [ans + 1, ans + w, ans + len, ans + 2])
      out.push({ q: `一个长方形长 ${len} 厘米、宽 ${w} 厘米，面积是多少平方厘米？`, opts, a: String(ans) })
    }
  }
  return out
}

const POOLS = {
  chinese: [
    ['“一寸光阴一寸金”的下一句是？', ['寸金难买寸光阴', '光阴似箭', '日月如梭', '惜时如金'], '寸金难买寸光阴'],
    ['“床前明月光”的作者是谁？', ['杜甫', '李白', '白居易', '王维'], '李白'],
    ['“春眠不觉晓”的下一句是？', ['处处闻啼鸟', '夜来风雨声', '花落知多少', '举头望明月'], '处处闻啼鸟'],
  ],
  english: [
    ['Which word means “苹果”?', ['apple', 'banana', 'orange', 'pear'], 'apple'],
    ['“book” 的中文意思是？', ['书', '笔', '桌子', '椅子'], '书'],
    ['Choose the past tense of “go”.', ['goed', 'went', 'gone', 'going'], 'went'],
  ],
  science: [
    ['水在标准大气压下的沸点是多少摄氏度？', ['0 摄氏度', '50 摄氏度', '100 摄氏度', '212 摄氏度'], '100 摄氏度'],
    ['下列哪种动物是哺乳动物？', ['鲨鱼', '海豚', '章鱼', '金鱼'], '海豚'],
    ['一年中有几个季节？', ['2 个', '3 个', '4 个', '5 个'], '4 个'],
  ],
}

function buildFromPools(n) {
  const out = []
  const pools = SUBJECT === 'mixed' ? ['chinese', 'english', 'science'] : [SUBJECT]
  for (let i = 0; i < n; i += 1) {
    const key = pools[i % pools.length]
    const pool = POOLS[key] || POOLS.science
    const [q, opts, a] = pick(pool)
    out.push({ q, opts: shuffle(opts.slice()), a })
  }
  return out
}

function buildTemplates(n) {
  const mathCount = SUBJECT === 'math' ? n : SUBJECT === 'mixed' ? Math.ceil(n * 0.6) : 0
  const math = buildMath(mathCount)
  const rest = n - math.length
  return math.concat(rest > 0 ? buildFromPools(rest) : [])
}

function toBank(items) {
  const seen = new Set()
  return {
    version: 1,
    questions: items.map((it, i) => {
      const type = /×|÷|\+|-|面积/.test(it.q) ? 'm' : 's'
      let id = `${GRADE}${type}${String(1000 + i).slice(-4)}`
      while (seen.has(id)) id = `${GRADE}${type}${String(1000 + i)}${Math.floor(rand() * 10)}`
      seen.add(id)
      const answer = ['A', 'B', 'C', 'D'][it.opts.indexOf(it.a)]
      return { id, text: it.q, options: it.opts, answer }
    }),
  }
}

async function viaLlm() {
  const base = process.env.LLM_BASE_URL || 'https://api.deepseek.com'
  const key = process.env.LLM_API_KEY
  const model = process.env.LLM_MODEL || 'deepseek-chat'
  if (!key) throw new Error('LLM_API_KEY 未设置')
  const prompt = `生成 ${COUNT} 道 ${GRADE} 年级中文单选题，面向小学/初中。严格输出 JSON 数组，每项 {"text":"题干","options":["A项","B项","C项","D项"],"answer":"A|B|C|D"}；四个选项互不相同，答案均衡；不要 markdown。`
  const res = await fetch(base.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0.8 }),
  })
  if (!res.ok) throw new Error('LLM HTTP ' + res.status)
  const data = await res.json()
  const text = data.choices?.[0]?.message?.content || ''
  const json = JSON.parse(text.replace(/^```(?:json)?/m, '').replace(/```$/m, '').trim())
  if (!Array.isArray(json)) throw new Error('LLM 未返回数组')
  return json.map((x) => ({ q: x.text, opts: x.options, a: x.options[['A', 'B', 'C', 'D'].indexOf(x.answer)] }))
}

let items
if (USE_LLM) {
  try { items = await viaLlm() } catch (e) { console.error('[generate-bank] LLM 失败，回退模板：' + e.message); items = buildTemplates(COUNT) }
} else {
  items = buildTemplates(COUNT)
}
const bank = toBank(items)
writeFileSync(OUT, JSON.stringify(bank) + '\n')
console.log(`[generate-bank] ${OUT} questions=${bank.questions.length} grade=${GRADE} subject=${SUBJECT}${USE_LLM ? ' (llm)' : ''}`)

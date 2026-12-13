#!/usr/bin/env node
// =============================================================================
// router-agent · 题库导入工具：CSV → questions.json（本地答题页题库）
//
// CSV 列（推荐带表头，表头大小写不敏感）：
//   question,optionA,optionB,optionC,optionD,answer[,id]
//   * 无表头时按位置解析（6 或 7 列；id 可省略，自动生成 q1..qN）；
//   * answer 仅接受 A/B/C/D（小写自动转大写）；
//   * 输出 questions.json：{"version":1,"questions":[{"id","text","options":[4],"answer"}]}
//
// 严格校验（失败即退出 1，不写输出文件）：
//   * 输入必须为合法 UTF-8（拒绝二进制/乱码）；禁止控制字符与换行；
//   * question ≤600 字节、每个选项 ≤300 字节、非空；选项恰好 4 个；
//   * id [a-z0-9]{1,16}，全局唯一；题干去重；
//   * 题目数 [min-questions, 200]，默认 ≥6（可用 --min-questions 调整）。
//
// 安全：错误/日志只引用行号与规则，不打印答案、选项或题干内容；
//       生成的 questions.json 权限 0600（含答案，仅服务端读取）；
//       默认题库随包公开，**正式部署必须替换题库**（见 README §15.3）。
//
// 用法：
//   node tools/quiz-bank-import.mjs --check <input.csv> [--min-questions 6]
//   node tools/quiz-bank-import.mjs --out <questions.json> <input.csv> [--force]
// 退出码：0 成功；1 校验/参数/IO 错误。
// =============================================================================
import fs from 'node:fs'
import path from 'node:path'

const LIMITS = {
  questionBytes: 600,
  optionBytes: 300,
  idChars: 16,
  minQuestionsDefault: 6,
  maxQuestions: 200,
}

function die(msg) {
  console.error('[quiz-bank-import] ERROR: ' + msg)
  process.exit(1)
}
function info(msg) {
  console.log('[quiz-bank-import] ' + msg)
}

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    csv: '',
    out: '',
    check: false,
    force: false,
    minQuestions: LIMITS.minQuestionsDefault,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    switch (a) {
      case '--check':
        opts.check = true
        break
      case '--out':
        opts.out = argv[++i] || ''
        break
      case '--min-questions':
        opts.minQuestions = Number(argv[++i] || '')
        break
      case '--force':
        opts.force = true
        break
      case '-h':
      case '--help':
        printUsage()
        process.exit(0)
        break
      default:
        if (a.startsWith('-')) die('unknown option: ' + a + ' (see --help)')
        if (opts.csv) die('more than one input CSV given')
        opts.csv = a
        break
    }
  }
  if (!opts.csv) die('missing input CSV (see --help)')
  if (!opts.check && !opts.out) die('--out <file> is required unless --check')
  if (!Number.isInteger(opts.minQuestions) || opts.minQuestions < 1 || opts.minQuestions > LIMITS.maxQuestions) {
    die(`--min-questions must be an integer in [1, ${LIMITS.maxQuestions}]`)
  }
  return opts
}

function printUsage() {
  console.log('usage: node tools/quiz-bank-import.mjs [--check] [--out <questions.json>]')
  console.log('                                     [--min-questions N] [--force] <input.csv>')
  console.log('  --check          只校验，不写文件')
  console.log('  --out <file>     输出 questions.json（默认要求不覆盖已有文件，--force 覆盖）')
  console.log('  --min-questions  最少题目数（默认 6）')
  console.log('CSV 列：question,optionA,optionB,optionC,optionD,answer[,id]')
}

// ---------------------------------------------------------------------------
// UTF-8 + CSV 解析（RFC4180 子集：双引号包裹、"" 转义；CRLF 兼容）
// ---------------------------------------------------------------------------
function decodeUtf8(buf) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  } catch {
    die('input is not valid UTF-8 (refuse to import binary/garbled CSV)')
  }
}

function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  let quoteAtFieldStart = true
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += c
      }
      continue
    }
    if (c === '"') {
      if (!quoteAtFieldStart) die('malformed CSV: quote inside unquoted field')
      inQuotes = true
      quoteAtFieldStart = false
      continue
    }
    if (c === ',') {
      row.push(field)
      field = ''
      quoteAtFieldStart = true
      continue
    }
    if (c === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      quoteAtFieldStart = true
      continue
    }
    if (c === '\r') continue // CRLF
    if (quoteAtFieldStart && (c === ' ' || c === '\t') && field === '') {
      field += c // 允许字段前空白（后续 trim 校验）
      continue
    }
    field += c
    quoteAtFieldStart = false
  }
  if (inQuotes) die('malformed CSV: unterminated quoted field')
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  // 去掉末尾空行
  while (rows.length > 0 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0].trim() === '') {
    rows.pop()
  }
  return rows
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const byteLen = (s) => Buffer.byteLength(s, 'utf8')

function fieldOk(name, value, maxBytes) {
  if (value.trim() === '') return `${name} must not be empty`
  if (CONTROL_CHARS.test(value)) return `${name} must not contain control characters or newlines`
  if (byteLen(value) > maxBytes) return `${name} exceeds ${maxBytes} bytes`
  return ''
}

const HEADER_NAMES = ['question', 'optiona', 'optionb', 'optionc', 'optiond', 'answer', 'id']

function resolveColumns(firstRow) {
  const lowered = firstRow.map((c) => c.trim().toLowerCase())
  if (lowered[0] === 'question') {
    const idx = {}
    for (let i = 0; i < lowered.length; i++) {
      const name = lowered[i]
      if (!HEADER_NAMES.includes(name)) die(`unknown CSV header column: "${firstRow[i].trim()}" (expected question,optionA-D,answer,id)`)
      if (idx[name] !== undefined) die(`duplicate CSV header column: "${firstRow[i].trim()}"`)
      idx[name] = i
    }
    for (const required of ['question', 'optiona', 'optionb', 'optionc', 'optiond', 'answer']) {
      if (idx[required] === undefined) die(`CSV header missing required column (${required})`)
    }
    if (idx.id === undefined) idx.id = -1
    return { header: true, idx, width: firstRow.length }
  }
  return { header: false, idx: { question: 0, optiona: 1, optionb: 2, optionc: 3, optiond: 4, answer: 5, id: 6 }, width: firstRow.length }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!fs.existsSync(opts.csv)) die('input CSV not found: ' + opts.csv)
  const text = decodeUtf8(fs.readFileSync(opts.csv))
  const rows = parseCsv(text)
  if (rows.length === 0) die('CSV is empty')

  const layout = resolveColumns(rows[0])
  const width = layout.header ? layout.width : rows[0].length
  if (layout.header && rows[0].length !== width) die('CSV header/row width mismatch')
  if (!layout.header && width !== 6 && width !== 7) die(`CSV must have 6 or 7 columns (question,optionA-D,answer[,id]); got ${width}`)

  const dataRows = rows.slice(layout.header ? 1 : 0)
  if (dataRows.length === 0) die('CSV has no data rows')

  const questions = []
  const seenQuestions = new Set()
  const seenIds = new Set()
  const rowLabel = (i) => (layout.header ? i + 2 : i + 1) // 按文件记录号（含表头）便于定位

  for (let i = 0; i < dataRows.length; i++) {
    const record = dataRows[i]
    if (record.length !== width) die(`row ${rowLabel(i)}: expected ${width} columns, got ${record.length}`)
    const at = (key) => (layout.idx[key] >= 0 ? (record[layout.idx[key]] || '').trim() : '')
    const question = (record[layout.idx.question] || '').trim()
    const options = ['optiona', 'optionb', 'optionc', 'optiond'].map((k) => (record[layout.idx[k]] || '').trim())
    const answerRaw = (record[layout.idx.answer] || '').trim().toUpperCase()
    const idRaw = at('id')

    const qErr = fieldOk('question', question, LIMITS.questionBytes)
    if (qErr) die(`row ${rowLabel(i)}: ${qErr}`)
    for (let o = 0; o < 4; o++) {
      const oErr = fieldOk(`option${String.fromCharCode(65 + o)}`, options[o], LIMITS.optionBytes)
      if (oErr) die(`row ${rowLabel(i)}: ${oErr}`)
    }
    if (!/^[A-D]$/.test(answerRaw)) die(`row ${rowLabel(i)}: answer must be one of A/B/C/D`)
    if (idRaw !== '') {
      if (!/^[a-z0-9]{1,16}$/.test(idRaw)) die(`row ${rowLabel(i)}: id must match [a-z0-9]{1,16}`)
      if (seenIds.has(idRaw)) die(`row ${rowLabel(i)}: duplicate id "${idRaw}"`)
      seenIds.add(idRaw)
    }
    if (seenQuestions.has(question)) die(`row ${rowLabel(i)}: duplicate question text`)
    seenQuestions.add(question)

    questions.push({ id: idRaw, text: question, options, answer: answerRaw })
  }

  // 自动 id（未提供 id 的行）：q1..qN，跳过已占用 id
  let next = 1
  for (const q of questions) {
    if (q.id) continue
    while (seenIds.has('q' + next)) next++
    if (next > 9999) die('too many auto-generated ids')
    q.id = 'q' + next
    seenIds.add(q.id)
    next++
  }

  if (questions.length < opts.minQuestions) {
    die(`only ${questions.length} question(s); minimum is ${opts.minQuestions} (use --min-questions to lower)`)
  }
  if (questions.length > LIMITS.maxQuestions) die(`too many questions (${questions.length}); maximum is ${LIMITS.maxQuestions}`)

  const bank = { version: 1, questions }
  const json = JSON.stringify(bank, null, 2) + '\n'

  if (opts.check) {
    info(`OK: ${questions.length} questions validated (min=${opts.minQuestions})`)
    info('note: output contains answers — write to /etc/kids-remote/questions.json (0600); see README §15.3')
    process.exit(0)
  }

  if (fs.existsSync(opts.out) && !opts.force) {
    die('output file exists (use --force to overwrite): ' + opts.out)
  }
  // 原子写（T33）：同目录临时文件（创建即 0600）→ 写入+fsync → rename 原子替换。
  // 任一步失败都清理临时文件，**原有输出文件保持不变**（不会出现半写/0477 窗口）。
  const outPath = path.resolve(opts.out)
  const outDir = path.dirname(outPath)
  const tmpPath = path.join(outDir, `.${path.basename(outPath)}.tmp.${process.pid}.${Date.now().toString(36)}`)
  let fd = null
  try {
    fs.mkdirSync(outDir, { recursive: true })
    fd = fs.openSync(tmpPath, 'wx', 0o600)
    fs.writeSync(fd, json)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.chmodSync(tmpPath, 0o600)
    fs.renameSync(tmpPath, outPath)
  } catch (e) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      /* ignore */
    }
    die('cannot write output atomically (existing file untouched): ' + (e.code || e.message))
  }
  try {
    fs.chmodSync(outPath, 0o600)
  } catch {
    /* ignore */
  }
  info(`wrote ${questions.length} questions to ${opts.out} (mode 0600, atomic rename)`)
  info('deploy: copy to /etc/kids-remote/questions.json and keep 0600; replace the public sample bank')
}

main()

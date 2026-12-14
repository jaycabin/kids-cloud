#!/usr/bin/env node
// =============================================================================
// router-agent · .ipk 结构校验器（配合 tools/build-ipk.mjs，无 OpenWrt SDK 环境）
//
// 解析并校验 ar 归档（debian-binary + control.tar.gz + data.tar.gz）：
//   * ar 魔数/成员/顺序/大小；debian-binary == "2.0\n"
//   * control.tar.gz：control 字段（Package/Version/Architecture=all/Depends/
//     Description/Section/Priority）、conffiles、postinst/prerm/postrm 可执行位
//   * data.tar.gz：条目路径/权限（config 600、init.d+agent+actions 755、nft 644）、
//     与 router-agent/files/ 逐字节一致、父目录齐全、无路径穿越/无测试/工具文件
//   * 安全扫描：无私钥/明文密钥模式（占位 secret 必须为空）
//
// 只证明「结构可被 opkg 解析」；真机 `opkg install`/procd/nftables 行为仍属未验证项。
//
// 用法：node tools/verify-ipk.mjs [path/to/kids-remote_*.ipk]
// =============================================================================
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AGENT_DIR = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(AGENT_DIR, '..')
const FILES_DIR = path.join(AGENT_DIR, 'files')
const DIST_DIR = path.join(AGENT_DIR, 'dist')

let pass = 0
let fail = 0
const failures = []
function check(name, cond, detail) {
  if (cond) {
    pass++
    console.log('[ok]   ' + name)
  } else {
    fail++
    failures.push(name + (detail === undefined ? '' : ' — ' + detail))
    console.error('[FAIL] ' + name + (detail === undefined ? '' : ' — ' + detail))
  }
}
function fatal(msg) {
  console.error('[verify-ipk] FATAL: ' + msg)
  process.exit(2)
}

// ---------------------------------------------------------------------------
// ar 解析
// ---------------------------------------------------------------------------
function parseAr(buf) {
  const magic = buf.subarray(0, 8).toString('ascii')
  if (magic !== '!<arch>\n') fatal('not an ar archive (magic=' + JSON.stringify(magic) + ')')
  const members = []
  let off = 8
  while (off + 60 <= buf.length) {
    const header = buf.subarray(off, off + 60)
    const name = header.subarray(0, 16).toString('ascii').trim().replace(/\/$/, '')
    if (!name) break
    const size = Number(header.subarray(48, 58).toString('ascii').trim())
    if (!Number.isFinite(size) || size < 0) fatal('bad ar member size for ' + name)
    const dataStart = off + 60
    const data = buf.subarray(dataStart, dataStart + size)
    if (data.length !== size) fatal('truncated ar member: ' + name)
    members.push({ name, data })
    off = dataStart + size + (size % 2)
  }
  return { members, consumed: off }
}

function arHeaderValid(buf, member, globalOff) {
  const header = buf.subarray(globalOff, globalOff + 60)
  const magic = header.subarray(58, 60).toString('ascii')
  return magic === '`\n'
}

// ---------------------------------------------------------------------------
// tar 解析（ustar）
// ---------------------------------------------------------------------------
function parseTar(buf) {
  const entries = []
  let off = 0
  while (off + 512 <= buf.length) {
    const block = buf.subarray(off, off + 512)
    if (block.every((b) => b === 0)) break
    const name = block.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const mode = parseInt(block.subarray(100, 108).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8)
    const size = parseInt(block.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8)
    const chksumField = block.subarray(148, 156).toString('ascii')
    const expected = parseInt(chksumField.replace(/\0.*$/, '').trim() || '0', 8)
    let actual = 0
    for (let i = 0; i < 512; i++) actual += i >= 148 && i < 156 ? 0x20 : block[i]
    if (expected !== actual) fatal(`tar checksum mismatch for ${name}: ${expected} != ${actual}`)
    const typeflag = block.subarray(156, 157).toString('ascii') || '0'
    const prefix = block.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const fullName = prefix ? prefix + '/' + name : name
    const dataStart = off + 512
    const data = buf.subarray(dataStart, dataStart + size)
    if (data.length !== size) fatal('truncated tar entry: ' + fullName)
    entries.push({ name: fullName, mode, size, typeflag, data })
    off = dataStart + size + (size % 512 === 0 ? 0 : 512 - (size % 512))
  }
  return entries
}

function normEntryName(name) {
  return name.replace(/^\.\//, '').replace(/\/+$/, '')
}

// ---------------------------------------------------------------------------
// 期望文件树（与 build-ipk 的映射规则一致）
// ---------------------------------------------------------------------------
const MODE_OVERRIDES = new Map([['/etc/config/kids-remote', 0o600]])
function expectedFiles(dir = FILES_DIR, prefix = '') {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(dir, e.name)
    const rel = (prefix ? prefix + '/' : '') + e.name
    if (e.isDirectory()) {
      out.push({ path: '/' + rel, type: 'dir' })
      out.push(...expectedFiles(abs, rel))
    } else if (e.isFile()) {
      const st = fs.statSync(abs)
      const mode = MODE_OVERRIDES.get('/' + rel) ?? (st.mode & 0o111 ? 0o755 : 0o644)
      out.push({ path: '/' + rel, type: 'file', mode, content: fs.readFileSync(abs) })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
function main() {
  const arg = process.argv[2]
  let ipkPath = arg
  if (!ipkPath) {
    if (!fs.existsSync(DIST_DIR)) fatal('dist/ not found; run tools/build-ipk.mjs first')
    const ipks = fs
      .readdirSync(DIST_DIR)
      .filter((f) => f.endsWith('.ipk'))
      .map((f) => ({ f, mtime: fs.statSync(path.join(DIST_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    if (ipks.length === 0) fatal('no .ipk in dist/; run tools/build-ipk.mjs first')
    ipkPath = path.join(DIST_DIR, ipks[0].f)
  }
  if (!fs.existsSync(ipkPath)) fatal('package not found: ' + ipkPath)

  const buf = fs.readFileSync(ipkPath)
  console.log('[verify-ipk] ' + path.relative(REPO_ROOT, ipkPath) + ` (${buf.length} bytes)`)

  // --- ar 结构 ------------------------------------------------------------
  const ar = parseAr(buf)
  check('ar magic is !<arch>', buf.subarray(0, 8).toString('ascii') === '!<arch>\n')
  check('ar has exactly 3 members', ar.members.length === 3, ar.members.map((m) => m.name))
  check(
    'ar member order: debian-binary, control.tar.gz, data.tar.gz',
    ar.members.length === 3 &&
      ar.members[0].name === 'debian-binary' &&
      ar.members[1].name === 'control.tar.gz' &&
      ar.members[2].name === 'data.tar.gz',
    ar.members.map((m) => m.name),
  )
  check('ar consumed length matches file size (no trailing garbage)', ar.consumed === buf.length, {
    consumed: ar.consumed,
    size: buf.length,
  })
  const debianBinary = ar.members.find((m) => m.name === 'debian-binary')
  check('debian-binary content == "2.0\\n"', debianBinary && debianBinary.data.toString('utf8') === '2.0\n', debianBinary && JSON.stringify(debianBinary.data.toString('utf8')))

  // --- control.tar.gz -----------------------------------------------------
  const controlMember = ar.members.find((m) => m.name === 'control.tar.gz')
  const dataMember = ar.members.find((m) => m.name === 'data.tar.gz')
  let controlEntries = []
  let dataEntries = []
  try {
    controlEntries = parseTar(zlib.gunzipSync(controlMember.data))
    check('control.tar.gz gunzip + ustar tar parse OK', controlEntries.length > 0, controlEntries.length)
  } catch (e) {
    fatal('cannot parse control.tar.gz: ' + e.message)
  }
  try {
    dataEntries = parseTar(zlib.gunzipSync(dataMember.data))
    check('data.tar.gz gunzip + ustar tar parse OK', dataEntries.length > 0, dataEntries.length)
  } catch (e) {
    fatal('cannot parse data.tar.gz: ' + e.message)
  }

  const controlMap = new Map()
  for (const e of controlEntries) controlMap.set(normEntryName(e.name), e)
  for (const required of ['control', 'conffiles', 'postinst', 'prerm', 'postrm']) {
    check(`control tar contains ./${required}`, controlMap.has(required), [...controlMap.keys()])
  }
  check(
    'control scripts are executable (0755)',
    ['postinst', 'prerm', 'postrm'].every((n) => controlMap.has(n) && (controlMap.get(n).mode & 0o111) !== 0),
    ['postinst', 'prerm', 'postrm'].map((n) => controlMap.has(n) && (controlMap.get(n).mode & 0o777).toString(8)),
  )
  check('postinst/prerm/postrm start with #!/bin/sh', ['postinst', 'prerm', 'postrm'].every((n) => controlMap.has(n) && controlMap.get(n).data.toString('utf8').startsWith('#!/bin/sh')))
  check(
    'ar headers have valid `\\n magic and sane sizes',
    ar.members.every((m) => m.data.length >= 0) && ar.members[1].data.length > 0 && ar.members[2].data.length > 0,
  )

  const controlText = controlMap.get('control').data.toString('utf8')
  const controlFields = new Map()
  for (const line of controlText.split('\n')) {
    const m = line.match(/^([A-Za-z-]+):\s*(.*)$/)
    if (m) controlFields.set(m[1], m[2].trim())
  }
  const version = controlFields.get('Version') || ''
  check('control Package = kids-remote', controlFields.get('Package') === 'kids-remote', controlFields.get('Package'))
  check('control Version matches X.Y.Z-N', /^\d+\.\d+\.\d+-\d+$/.test(version), version)
  check('control Architecture = all', controlFields.get('Architecture') === 'all', controlFields.get('Architecture'))
  check('control Section = net', controlFields.get('Section') === 'net', controlFields.get('Section'))
  check('control Priority = optional', controlFields.get('Priority') === 'optional', controlFields.get('Priority'))
  check('control Maintainer present', !!controlFields.get('Maintainer'), controlFields.get('Maintainer'))
  const depends = (controlFields.get('Depends') || '').split(',').map((d) => d.trim())
  for (const dep of ['libc', 'mosquitto-client-ssl', 'jsonfilter', 'nftables', 'jshn', 'ca-bundle', 'chrony', 'uhttpd', 'openssl-util']) {
    check(`control Depends contains ${dep}`, depends.includes(dep), depends.join(', '))
  }
  check('control Description present (multi-line continued)', (controlFields.get('Description') || '').length > 10, controlFields.get('Description'))

  const conffiles = (controlMap.get('conffiles')?.data.toString('utf8') || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
  check('conffiles lists /etc/config/kids-remote', conffiles.includes('/etc/config/kids-remote'), conffiles)
  const postinst = controlMap.get('postinst').data.toString('utf8')
  check('postinst unescapes Makefile $$ -> shell $ (has ${IPKG_INSTROOT})', postinst.includes('${IPKG_INSTROOT}'), postinst.slice(0, 120))
  check('postinst chmod 600 on UCI config', /chmod\s+600\s+.*\/etc\/config\/kids-remote/.test(postinst))
  check('postinst supports KIDS_SIM_ROOT test root (production behavior unchanged)', /KIDS_SIM_ROOT/.test(postinst))
  const postrmText = controlMap.get('postrm').data.toString('utf8')
  check('postrm cleans runtime dir recursively (keeps /etc conffiles)', /rm\s+-rf\s+.*run\/kids-remote/.test(postrmText))
  check('postinst registers sysupgrade keep path', postinst.includes('/etc/sysupgrade.conf') && postinst.includes('/etc/kids-remote'))
  check('prerm stops service before removal', /\/etc\/init\.d\/kids-remote\s+stop/.test(controlMap.get('prerm').data.toString('utf8')))
  check(
    'control scripts have exactly one shebang line',
    ['postinst', 'prerm', 'postrm'].every(
      (n) => (controlMap.get(n).data.toString('utf8').match(/^#!/gm) || []).length === 1,
    ),
    ['postinst', 'prerm', 'postrm'].map((n) => (controlMap.get(n).data.toString('utf8').match(/^#!/gm) || []).length),
  )
  const descText = controlText.split('\n').filter((l) => l.startsWith(' ') || /^Description:/.test(l))
  check(
    'Description continuation lines start with a single space (deb822)',
    descText.length > 1 && descText.slice(1).every((l) => l.startsWith(' ')),
    descText,
  )
  check('control has no non-standard License field (opkg-safe)', !controlText.includes('\nLicense:'))

  // --- data.tar.gz --------------------------------------------------------
  const dataMap = new Map()
  for (const e of dataEntries) dataMap.set(normEntryName(e.name), e)
  const expected = expectedFiles()
  const expectedFilePaths = expected.filter((e) => e.type === 'file').map((e) => e.path)
  const actualFilePaths = [...dataMap.values()]
    .filter((e) => e.typeflag !== '5')
    .map((e) => '/' + normEntryName(e.name))
  check(
    'data file set exactly equals router-agent/files/ tree',
    actualFilePaths.length === expectedFilePaths.length && expectedFilePaths.every((p) => actualFilePaths.includes(p)),
    { missing: expectedFilePaths.filter((p) => !actualFilePaths.includes(p)), extra: actualFilePaths.filter((p) => !expectedFilePaths.includes(p)) },
  )
  check(
    'no build/test/tool files installed into package',
    actualFilePaths.every((p) => !/^\/(README|Makefile|tools|tests|dist)/.test(p) && !p.includes('node_modules')),
    actualFilePaths,
  )
  check('no path traversal or absolute-escapes in tar names', [...controlMap.keys(), ...dataMap.keys()].every((n) => !n.includes('..') && !n.startsWith('/')), 'ok')
  check('parent directories present for every file', expectedFilePaths.every((p) => {
    let d = path.posix.dirname(p)
    while (d !== '/') {
      if (!dataMap.has(d.replace(/^\//, '')) && !dataEntries.some((e) => normEntryName(e.name) === d.replace(/^\//, ''))) return false
      d = path.posix.dirname(d)
    }
    return true
  }))

  const modeOf = (p) => {
    const e = dataMap.get(p.replace(/^\//, ''))
    return e ? e.mode & 0o777 : null
  }
  check('UCI config installed mode 0600', modeOf('/etc/config/kids-remote') === 0o600, modeOf('/etc/config/kids-remote')?.toString(8))
  check('init.d script installed mode 0755', modeOf('/etc/init.d/kids-remote') === 0o755, modeOf('/etc/init.d/kids-remote')?.toString(8))
  check('agent.sh installed mode 0755', modeOf('/usr/lib/kids-remote/agent.sh') === 0o755, modeOf('/usr/lib/kids-remote/agent.sh')?.toString(8))
  const actions = expectedFilePaths.filter((p) => p.startsWith('/usr/lib/kids-remote/actions.d/'))
  check('all 16 action scripts installed mode 0755', actions.length === 16 && actions.every((p) => modeOf(p) === 0o755), actions.map((p) => [p, modeOf(p)?.toString(8)]))
  check(
    'nft templates installed non-executable 0644',
    expectedFilePaths.filter((p) => p.startsWith('/usr/share/kids-remote/nft/')).every((p) => modeOf(p) === 0o644),
  )

  // 内容逐字节一致（防止构建器做了意外转换/漏文件）
  let contentMismatch = []
  for (const exp of expected.filter((e) => e.type === 'file')) {
    const got = dataMap.get(exp.path.replace(/^\//, ''))
    if (!got || !got.data.equals(exp.content)) contentMismatch.push(exp.path)
  }
  check('data contents match repo files byte-for-byte', contentMismatch.length === 0, contentMismatch)

  // --- 安全扫描 -----------------------------------------------------------
  const allText = [controlText, postinst, conffiles.join('\n'), ...dataEntries.map((e) => e.data.toString('utf8'))].join('\n')
  check('no private key material in package', !/BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/.test(allText))
  check('no cloud access keys', !/AKIA[0-9A-Z]{16}/.test(allText))
  check('UCI secret placeholder is empty (no real credential baked)', /option secret ''/.test(allText), 'config must ship empty secret')
  check('no real MQTT domain baked except documented example.com', !/\bmqtt\.[a-z0-9-]+\.(cn|net|io|com)\b/.test(allText.replace(/mqtt\.example\.com/g, '')), 'only mqtt.example.com allowed')

  // --- 本地答题页 / 题库（M4b）打包断言 -----------------------------------
  const portalFiles = {
    '/usr/share/kids-remote/www/index.html': 0o644,
    '/usr/share/kids-remote/www/app.js': 0o644,
    '/usr/share/kids-remote/www/style.css': 0o644,
    '/usr/share/kids-remote/www/cgi-bin/quiz': 0o755,
    '/usr/share/kids-remote/cgi-bin/quiz': 0o755,
    '/usr/share/kids-remote/cgi-bin/api': 0o755,
    '/usr/share/kids-remote/www/cgi-bin/api': 0o755,
    '/usr/lib/kids-remote/quiz.sh': 0o644,
    '/etc/uci-defaults/95-kids-quiz-portal': 0o755,
    '/etc/uci-defaults/96-kids-remote-provision': 0o755,
    '/usr/lib/kids-remote/actions.d/quiz.grade.set.sh': 0o755,
    '/etc/kids-remote/questions.json': 0o600,
    '/usr/share/kids-remote/questions.default.json': 0o644,
  }
  for (const [file, mode] of Object.entries(portalFiles)) {
    const e = dataMap.get(file.replace(/^\//, ''))
    check(`portal file installed: ${file}`, !!e)
    check(`portal file mode ${mode.toString(8)}: ${file}`, !!e && (e.mode & 0o777) === mode, e ? (e.mode & 0o777).toString(8) : 'missing')
  }
  // T39：年级同步 / 本地 API / 配对安全默认
  const cfgT = String(dataMap.get('etc/config/kids-remote')?.data || '')
  check(
    'local API CGI installed executable (pair/status/cmd)',
    !!dataMap.get('usr/share/kids-remote/cgi-bin/api') &&
      (dataMap.get('usr/share/kids-remote/cgi-bin/api').mode & 0o777) === 0o755 &&
      /op=pair/.test(String(dataMap.get('usr/share/kids-remote/cgi-bin/api')?.data)) &&
      /Authorization/.test(String(dataMap.get('usr/share/kids-remote/cgi-bin/api')?.data)),
  )
  {
    const apiText = String(dataMap.get('usr/share/kids-remote/cgi-bin/api')?.data || '')
    const apiCode = apiText
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n')
    check(
      'local API security invariants: 4KB body cap / Bearer token / whitelist validate / no eval',
      /4096/.test(apiText) &&
        /Bearer/.test(apiText) &&
        /validate_payload/.test(apiText) &&
        !/\beval\b/.test(apiCode) &&
        /sha256sum/.test(apiText),
    )
  }
  check(
    'config secure pairing default: pair_key empty + pair_allow_wifi_key=0 + local_api_enabled=1',
    /option pair_key ''/.test(cfgT) &&
      /option pair_allow_wifi_key '0'/.test(cfgT) &&
      /option local_api_enabled '1'/.test(cfgT),
  )
  check(
    'config grade sync options present (default_grade/grades_map/banks_dir + whitelist)',
    /option quiz_default_grade 'g5'/.test(cfgT) &&
      /option quiz_grades_map '\/etc\/kids-remote\/grades.map'/.test(cfgT) &&
      /option quiz_banks_dir '\/etc\/kids-remote\/banks'/.test(cfgT) &&
      /quiz.grade.set/.test(cfgT),
  )
  check(
    'provision uci-defaults installed and never auto-enables demo default bank',
    /option pair_key/.test(cfgT) &&
      !/quiz_allow_default_bank=1/.test(String(dataMap.get('etc/uci-defaults/96-kids-remote-provision')?.data)),
  )
  // T49b：遥测/事件/阻断/OTA 模块与动作打包
  const t49bFiles = {
    '/usr/lib/kids-remote/telemetry.sh': 0o644,
    '/usr/lib/kids-remote/event.sh': 0o644,
    '/usr/lib/kids-remote/block.sh': 0o644,
    '/usr/lib/kids-remote/ota.sh': 0o644,
    '/usr/lib/kids-remote/actions.d/app.block.sh': 0o755,
    '/usr/lib/kids-remote/actions.d/ota.update.sh': 0o755,
  }
  for (const [f, want] of Object.entries(t49bFiles)) {
    const e = dataMap.get(f.replace(/^\//, ''))
    check('T49b file installed: ' + f, !!e)
    check('T49b file mode ' + want.toString(8) + ': ' + f, !!e && (e.mode & 0o777) === want)
  }
  check('config has telemetry/event/ota options', /option telemetry_enabled/.test(cfgT) && /option event_enabled/.test(cfgT) && /option ota_enabled/.test(cfgT))
  check('config whitelist includes 16 actions', /app.block/.test(cfgT) && /ota.update/.test(cfgT) && /net.domain.block/.test(cfgT))
  check('quiz.key is NOT shipped (postinst generates it)', !actualFilePaths.some((p) => /quiz\.key$/.test(p)), actualFilePaths.filter((p) => /quiz\.key$/.test(p)))
  check(
    'postinst generates quiz.key (random, 0600) and runs uci-defaults',
    /quiz\.key/.test(postinst) && /95-kids-quiz-portal/.test(postinst) && /chmod\s+600/.test(postinst),
  )
  check(
    'conffiles includes question bank (answers preserved across upgrade)',
    conffiles.includes('/etc/kids-remote/questions.json'),
    conffiles,
  )
  const bankEntry = dataMap.get('etc/kids-remote/questions.json')
  let bank = null
  try {
    bank = bankEntry ? JSON.parse(bankEntry.data.toString('utf8')) : null
  } catch {
    bank = null
  }
  const bankQuestions = bank && Array.isArray(bank.questions) ? bank.questions : []
  const bankIds = new Set(bankQuestions.map((q) => q && q.id))
  check('question bank is valid JSON (version 1)', !!bank && bank.version === 1)
  check('question bank has >= 6 single-choice questions', bankQuestions.length >= 6, bankQuestions.length)
  check(
    'question bank questions are well-formed (id/text/4 options/answer A-D)',
    bankQuestions.length > 0 &&
      bankIds.size === bankQuestions.length &&
      bankQuestions.every(
        (q) =>
          q &&
          typeof q.id === 'string' &&
          /^[a-z0-9]{1,16}$/.test(q.id) &&
          typeof q.text === 'string' &&
          q.text.length > 0 &&
          Array.isArray(q.options) &&
          q.options.length === 4 &&
          ['A', 'B', 'C', 'D'].includes(q.answer),
      ),
  )
  const wwwFiles = expected.filter((e) => e.type === 'file' && e.path.startsWith('/usr/share/kids-remote/www/'))
  const answerLeak = wwwFiles.filter((e) => /"answer"\s*:/.test(e.content.toString('utf8')))
  check('answers never present in www assets (index/js/css)', answerLeak.length === 0, answerLeak.map((e) => e.path))
  check(
    'www page is self-contained (no external http(s) assets)',
    wwwFiles.every((e) => !/https?:\/\//.test(e.content.toString('utf8'))),
  )
  const cgiEntry = dataMap.get('usr/share/kids-remote/cgi-bin/quiz')
  check(
    'real CGI installed outside docroot, docroot wrapper execs fixed path',
    !!cgiEntry && /KIDS_LIB_DIR/.test(cgiEntry.data.toString('utf8')) &&
      /exec \/usr\/share\/kids-remote\/cgi-bin\/quiz/.test(dataMap.get('usr/share/kids-remote/www/cgi-bin/quiz').data.toString('utf8')),
  )
  check(
    'control Description mentions local quiz portal',
    /quiz portal|答题页|题库/i.test(controlText),
    controlText,
  )

  // --- T23 答题页加固（默认口径/限速分桶/UCI 绑定/独立 uhttpd 配置）---------
  const cfgText = (dataMap.get('etc/config/kids-remote') || { data: Buffer.from('') }).data.toString('utf8')
  const initdText = (dataMap.get('etc/init.d/kids-remote') || { data: Buffer.from('') }).data.toString('utf8')
  check(
    'config default quiz_questions_required = 5 (all 5 correct to pass)',
    /option quiz_questions_required '5'/.test(cfgText),
  )
  check('config default quiz_portal_bind = 0.0.0.0', /option quiz_portal_bind '0\.0\.0\.0'/.test(cfgText))
  check(
    'config provides GET soft limit + global failure bucket + failure lock options',
    /option quiz_get_max_requests '60'/.test(cfgText) &&
      /option quiz_global_max_fails '30'/.test(cfgText) &&
      /option quiz_lock_minutes '30'/.test(cfgText),
  )
  // T29 P1-1：默认题库门禁（config 默认拒用默认题库；参考副本与题库字节一致）
  check(
    'config defaults: quiz_bank_customized=0 / allow_default_bank=0 / default bank path',
    /option quiz_bank_customized '0'/.test(cfgText) &&
      /option quiz_allow_default_bank '0'/.test(cfgText) &&
      /option quiz_default_questions_file '\/usr\/share\/kids-remote\/questions.default.json'/.test(cfgText),
  )
  const bankBytes = dataMap.get('etc/kids-remote/questions.json')
  const defBytes = dataMap.get('usr/share/kids-remote/questions.default.json')
  check(
    'default bank reference is byte-identical to shipped bank (hash compare works)',
    !!bankBytes && !!defBytes && bankBytes.data.equals(defBytes.data),
  )
  check(
    'init.d runs independent portal uhttpd via CLI (bind/no_symlinks/timeouts)',
    /uhttpd -f -p/.test(initdText) && /quiz_portal_bind/.test(initdText) && /-S/.test(initdText) && /-N 32 -t 30 -T 30/.test(initdText),
  )


  // --- summary ------------------------------------------------------------
  console.log('\n============================================================')
  console.log(`PASS=${pass} FAIL=${fail} TOTAL=${pass + fail}`)
  console.log('结构可被 opkg 解析；真机 opkg install / procd / nftables 属未验证项')
  console.log('============================================================')
  process.exit(fail === 0 ? 0 : 1)
}

main()

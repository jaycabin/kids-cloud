#!/usr/bin/env node
// =============================================================================
// router-agent · .ipk 安装/升级/卸载生命周期模拟（无 root / 无 OpenWrt 设备）
//
// 覆盖（离线可回归）：
//   1. 构建/读取 .ipk（ar：debian-binary + control.tar.gz + data.tar.gz）；
//   2. 解包到临时 rootfs，校验文件树与权限（config 600、init.d/agent/actions/CGI
//      755、题库 600、quiz.key 不在包内）；
//   3. 模拟安装：写入 opkg info（control/list/conffiles）→ 执行 postinst
//      （KIDS_SIM_ROOT 把路径重定向到 rootfs）→ 断言目录/权限/sysupgrade 行/
//      quiz.key 生成/服务 enable；
//   4. postinst 幂等：二次执行不重复 sysupgrade 行、不覆盖 quiz.key；
//   5. 升级模拟：conffiles（config/questions）保留用户修改；非 conffile 文件被新包覆盖；
//      state.json / quiz.key 保留；postinst 再次执行仍幂等；
//   6. prerm：调用 init.d stop/disable（用可观测 stub 记录）；
//   7. postrm：递归清理 /run/kids-remote，保留 /etc/kids-remote 与 conffiles。
//
// 边界：这是对 opkg/procd/sysupgrade 的**行为模拟**，不代表真机安装成功；
//       真机 opkg install/upgrade/remove、procd 启停、sysupgrade 保留仍需设备验证。
// 生产行为不变：postinst/prerm/postrm 仅在 KIDS_SIM_ROOT 非空时重定向路径。
//
// 用法：node tools/simulate-install.mjs [--ipk <path>] [--keep]
// 退出码：0 = 全部 PASS；1 = 有 FAIL。
// =============================================================================
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AGENT_DIR = path.resolve(HERE, '..')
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
  console.error('[simulate-install] FATAL: ' + msg)
  process.exit(2)
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

// ---------------------------------------------------------------------------
// ar / tar 解析（与 build-ipk.mjs 对称，独立实现便于排障）
// ---------------------------------------------------------------------------
function parseAr(buf) {
  if (buf.subarray(0, 8).toString('ascii') !== '!<arch>\n') fatal('not an ar archive')
  const members = {}
  let off = 8
  while (off + 60 <= buf.length) {
    const header = buf.subarray(off, off + 60)
    const name = header.subarray(0, 16).toString('ascii').trim().replace(/\/$/, '')
    if (!name) break
    const size = Number(header.subarray(48, 58).toString('ascii').trim())
    if (!Number.isFinite(size) || size < 0) fatal('bad ar member size: ' + name)
    members[name] = buf.subarray(off + 60, off + 60 + size)
    off += 60 + size + (size % 2)
  }
  return members
}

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
    if (expected !== actual) fatal(`tar checksum mismatch for ${name}`)
    const typeflag = block.subarray(156, 157).toString('ascii') || '0'
    const prefix = block.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const fullName = prefix ? prefix + '/' + name : name
    const data = buf.subarray(off + 512, off + 512 + size)
    entries.push({ name: fullName, mode, size, typeflag, data })
    off = off + 512 + size + (size % 512 === 0 ? 0 : 512 - (size % 512))
  }
  return entries
}

const norm = (name) => name.replace(/^\.\//, '').replace(/\/+$/, '')

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    ...opts,
    env: { ...process.env, IPKG_INSTROOT: '', ...(opts.env || {}) },
  })
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' }
}

function chmodIfExists(p, mode) {
  try {
    fs.chmodSync(p, mode)
  } catch {
    /* ignore */
  }
}

function modeOf(p) {
  try {
    return fs.statSync(p).mode & 0o777
  } catch {
    return null
  }
}

function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
function main() {
  const argv = process.argv.slice(2)
  const keep = argv.includes('--keep')
  const ipkArgIdx = argv.indexOf('--ipk')
  const explicitIpk = ipkArgIdx >= 0 ? argv[ipkArgIdx + 1] : ''

  // 1) 构建
  if (!explicitIpk) {
    const build = run(process.execPath, [path.join(HERE, 'build-ipk.mjs')], { cwd: AGENT_DIR })
    check('build-ipk.mjs 成功（无 OpenWrt SDK）', build.status === 0, build.stderr.slice(0, 300))
  }
  let ipkPath = explicitIpk
  if (!ipkPath) {
    const ipks = fs.existsSync(DIST_DIR)
      ? fs.readdirSync(DIST_DIR).filter((f) => f.endsWith('.ipk')).sort()
      : []
    check('dist/ 存在 .ipk 产物', ipks.length > 0, ipks)
    if (ipks.length === 0) fatal('no ipk in dist/')
    ipkPath = path.join(DIST_DIR, ipks[ipks.length - 1])
  }
  check('ipk 文件存在', fs.existsSync(ipkPath), ipkPath)
  if (!fs.existsSync(ipkPath)) fatal('ipk not found')

  const ipkBuf = fs.readFileSync(ipkPath)
  console.log(`[simulate-install] ipk=${path.relative(AGENT_DIR, ipkPath)} size=${ipkBuf.length}`)
  const ar = parseAr(ipkBuf)
  check('ar 含 debian-binary/control.tar.gz/data.tar.gz', !!(ar['debian-binary'] && ar['control.tar.gz'] && ar['data.tar.gz']))
  check('debian-binary = "2.0"', ar['debian-binary'] && ar['debian-binary'].toString('utf8') === '2.0\n')

  const controlEntries = parseTar(zlib.gunzipSync(ar['control.tar.gz']))
  const dataEntries = parseTar(zlib.gunzipSync(ar['data.tar.gz']))
  const controlMap = new Map()
  for (const e of controlEntries) controlMap.set(norm(e.name), e)
  const dataMap = new Map()
  for (const e of dataEntries) dataMap.set(norm(e.name), e)

  const controlText = controlMap.get('control').data.toString('utf8')
  const conffiles = (controlMap.get('conffiles')?.data.toString('utf8') || '')
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)
  const postinst = controlMap.get('postinst').data.toString('utf8')
  const prerm = controlMap.get('prerm').data.toString('utf8')
  const postrm = controlMap.get('postrm').data.toString('utf8')
  check('control 含 conffiles（UCI + 题库）', conffiles.includes('/etc/config/kids-remote') && conffiles.includes('/etc/kids-remote/questions.json'), conffiles)
  check('postinst/prerm/postrm 存在且支持 KIDS_SIM_ROOT 测试根', /KIDS_SIM_ROOT/.test(postinst) && /KIDS_SIM_ROOT/.test(prerm) && /KIDS_SIM_ROOT/.test(postrm))
  check('control 中无 quiz.key（密钥只在设备生成）', !dataMap.has('etc/kids-remote/quiz.key'))

  // 2) 解包到临时 rootfs
  // 注意：/tmp 在部分开发机是 noexec，shell 的 [ -x ] 会按 access(X_OK) 判定失败，
  // 而 postinst 用 [ -x ] 检查 init.d/uci-defaults；因此临时 rootfs 放在仓库内可执行目录，
  // 结束后清理（.gitignore 已忽略 .sim-rootfs-*）。
  const tmpDir = fs.mkdtempSync(path.join(AGENT_DIR, '.sim-rootfs-'))
  const rootfs = path.join(tmpDir, 'rootfs')
  const scriptsDir = path.join(tmpDir, 'scripts')
  fs.mkdirSync(rootfs, { recursive: true })
  fs.mkdirSync(scriptsDir, { recursive: true })
  const lifecycleLog = path.join(tmpDir, 'lifecycle.log')
  fs.writeFileSync(lifecycleLog, '')

  const installed = new Map() // path -> {mode, content}
  for (const e of dataEntries) {
    const rel = norm(e.name)
    if (!rel) continue
    if (rel.includes('..') || rel.startsWith('/')) fatal('unsafe path in data.tar: ' + rel)
    const abs = path.join(rootfs, rel)
    if (e.typeflag === '5') {
      fs.mkdirSync(abs, { recursive: true })
      chmodIfExists(abs, e.mode || 0o755)
    } else {
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, e.data)
      chmodIfExists(abs, e.mode)
      installed.set('/' + rel, { mode: e.mode, content: e.data })
    }
  }

  // 3) 安装文件树 / 权限断言
  const required = {
    '/etc/config/kids-remote': 0o600,
    '/etc/kids-remote/questions.json': 0o600,
    '/etc/uci-defaults/95-kids-quiz-portal': 0o755,
    '/etc/uci-defaults/96-kids-remote-provision': 0o755,
    '/etc/init.d/kids-remote': 0o755,
    '/usr/lib/kids-remote/agent.sh': 0o755,
    '/usr/lib/kids-remote/quiz.sh': 0o644,
    '/usr/lib/kids-remote/actions.d/quiz.unlock.sh': 0o755,
    '/usr/lib/kids-remote/actions.d/quiz.grade.set.sh': 0o755,
    '/usr/lib/kids-remote/actions.d/app.block.sh': 0o755,
    '/usr/lib/kids-remote/actions.d/ota.update.sh': 0o755,
    '/usr/lib/kids-remote/telemetry.sh': 0o644,
    '/usr/lib/kids-remote/event.sh': 0o644,
    '/usr/lib/kids-remote/block.sh': 0o644,
    '/usr/lib/kids-remote/ota.sh': 0o644,
    '/usr/share/kids-remote/cgi-bin/quiz': 0o755,
    '/usr/share/kids-remote/cgi-bin/api': 0o755,
    '/usr/share/kids-remote/www/cgi-bin/api': 0o755,
    '/usr/share/kids-remote/www/index.html': 0o644,
    '/usr/share/kids-remote/questions.default.json': 0o644,
    '/usr/share/kids-remote/nft/blocked.nft': 0o644,
  }
  for (const [rel, want] of Object.entries(required)) {
    const got = installed.get(rel)
    check(`安装文件存在: ${rel}`, !!got)
    check(`安装权限 ${want.toString(8)}: ${rel}`, !!got && got.mode === want, got ? got.mode.toString(8) : 'missing')
  }
  check('actions.d 共 19 个可执行动作', [...installed.keys()].filter((p) => p.startsWith('/usr/lib/kids-remote/actions.d/')).length === 19)
  check('postinst 运行 96 provision（配对密钥/题库门禁）', /96-kids-remote-provision/.test(postinst))
  check('quiz.key 未随包安装', !installed.has('/etc/kids-remote/quiz.key'))
  // P1-1：默认题库参考副本必须与随包默认题库字节一致（运行时据此判定"未替换默认题库"）
  {
    const bank = installed.get('/etc/kids-remote/questions.json')
    const ref = installed.get('/usr/share/kids-remote/questions.default.json')
    check('默认题库参考副本存在', !!ref)
    check('默认题库参考副本与随包题库字节一致', !!bank && !!ref && bank.content.equals(ref.content))
  }
  check('未安装测试/工具/README 文件', ![...installed.keys()].some((p) => /^\/(tests|tools|README|dist)/.test(p)))

  // 4) opkg 元数据（模拟 opkg info）
  const infoDir = path.join(rootfs, 'usr/lib/opkg/info')
  fs.mkdirSync(infoDir, { recursive: true })
  fs.writeFileSync(path.join(infoDir, 'kids-remote.control'), controlText)
  fs.writeFileSync(path.join(infoDir, 'kids-remote.list'), [...installed.keys()].join('\n') + '\n')
  fs.writeFileSync(path.join(infoDir, 'kids-remote.conffiles'), conffiles.join('\n') + '\n')
  check('opkg info: control/list/conffiles 落盘', fs.existsSync(path.join(infoDir, 'kids-remote.control')) && fs.existsSync(path.join(infoDir, 'kids-remote.conffiles')))

  // 5) 安装 postinst/prerm/postrm（opkg 会执行 control 脚本）
  const scriptPath = (name, text) => {
    const p = path.join(scriptsDir, name)
    fs.writeFileSync(p, text)
    fs.chmodSync(p, 0o755)
    return p
  }
  const postinstPath = scriptPath('postinst', postinst)
  const prermPath = scriptPath('prerm', prerm)
  const postrmPath = scriptPath('postrm', postrm)

  // init.d stub：真实 init.d 需要 /etc/rc.common 与 root，模拟器用可观测 stub 记录 enable/stop/disable
  const stubInitd = () => {
    const initd = path.join(rootfs, 'etc/init.d/kids-remote')
    fs.writeFileSync(
      initd,
      '#!/bin/sh\n# TEST STUB (simulate-install): 记录生命周期调用，不启动真实服务\nprintf \'%s\\n\' "$1" >> "${KIDS_SIM_LOG:-/dev/null}"\nexit 0\n',
    )
    fs.chmodSync(initd, 0o755)
  }
  stubInitd()

  const runLifecycle = (p, extraEnv = {}) => {
    const res = run('sh', [p], {
      cwd: tmpDir,
      env: { KIDS_SIM_ROOT: rootfs, KIDS_SIM_LOG: lifecycleLog, ...extraEnv },
    })
    return res
  }
  const lifecycleCalls = () => readText(lifecycleLog).split('\n').filter(Boolean)

  // install: postinst
  let res = runLifecycle(postinstPath)
  check('安装 postinst 退出码 0', res.status === 0, res.stderr.slice(0, 300))
  check('/etc/kids-remote 目录 700', modeOf(path.join(rootfs, 'etc/kids-remote')) === 0o700)
  check('/run/kids-remote 目录 755', modeOf(path.join(rootfs, 'run/kids-remote')) === 0o755)
  const sysup1 = readText(path.join(rootfs, 'etc/sysupgrade.conf'))
  const sysupPaths1 = sysup1.split('\n').filter(Boolean)
  check('sysupgrade.conf 登记 17 条保留路径（逐项、不含 version）', sysupPaths1.length === 17 && sysupPaths1.includes('/etc/config/kids-remote') && sysupPaths1.includes('/etc/kids-remote/ota.pub') && sysupPaths1.includes('/etc/kids-remote/client-ca.crt') && sysupPaths1.includes('/etc/kids-remote/ota/') && !sysupPaths1.includes('/etc/kids-remote') && !sysupPaths1.includes('/etc/kids-remote/version'), sysup1)
  const keyPath = path.join(rootfs, 'etc/kids-remote/quiz.key')
  const key1 = readText(keyPath).trim()
  check('postinst 生成 quiz.key（64 hex，600）', /^[0-9a-f]{64}$/.test(key1) && modeOf(keyPath) === 0o600, `${key1.length}`)
  check('题库权限收紧为 600', modeOf(path.join(rootfs, 'etc/kids-remote/questions.json')) === 0o600)
  check('install: init.d enable 被调用', lifecycleCalls().includes('enable'), lifecycleCalls())

  // 6) 幂等：再次 postinst
  const keyHash1 = sha256(fs.readFileSync(keyPath))
  res = runLifecycle(postinstPath)
  check('重复 postinst 退出码 0', res.status === 0, res.stderr.slice(0, 300))
  const sysup2 = readText(path.join(rootfs, 'etc/sysupgrade.conf'))
  check('重复 postinst 不重复 sysupgrade 行', sysup2 === sysup1 && sysup2.split('\n').filter(Boolean).length === 17, sysup2)
  check('重复 postinst 不覆盖 quiz.key', sha256(fs.readFileSync(keyPath)) === keyHash1)
  check('重复 postinst enable 幂等记录（2 次）', lifecycleCalls().filter((c) => c === 'enable').length === 2)

  // 7) 模拟用户数据（安装后）
  const cfgPath = path.join(rootfs, 'etc/config/kids-remote')
  fs.appendFileSync(cfgPath, '\n# user-change-after-install\n')
  const bankPath = path.join(rootfs, 'etc/kids-remote/questions.json')
  const userBank = '{"version":1,"questions":[{"id":"u1","text":"用户自定义题库","options":["甲","乙","丙","丁"],"answer":"A"}]}\n'
  fs.writeFileSync(bankPath, userBank)
  const statePath = path.join(rootfs, 'etc/kids-remote/state.json')
  fs.writeFileSync(statePath, '{"v":1,"state":"locked"}\n')
  fs.writeFileSync(path.join(rootfs, 'run/kids-remote/state.json'), '{"v":1,"state":"locked"}\n')
  const cfgHash = sha256(fs.readFileSync(cfgPath))
  const bankHash = sha256(fs.readFileSync(bankPath))
  const stateHash = sha256(fs.readFileSync(statePath))

  // 非 conffile 文件被用户篡改，升级应恢复为新包内容
  fs.appendFileSync(path.join(rootfs, 'usr/share/kids-remote/www/index.html'), '<!-- user-tampered -->\n')

  // 8) 升级：重放 data.tar（conffiles 保留用户内容，其它文件覆盖），然后 postinst
  for (const e of dataEntries) {
    const rel = norm(e.name)
    if (!rel || e.typeflag === '5') continue
    const abs = path.join(rootfs, rel)
    const pkgPath = '/' + rel
    if (conffiles.includes(pkgPath) && fs.existsSync(abs)) continue // opkg conffiles：保留用户修改
    fs.writeFileSync(abs, e.data)
    chmodIfExists(abs, e.mode)
  }
  stubInitd()
  res = runLifecycle(postinstPath)
  check('升级 postinst 退出码 0', res.status === 0, res.stderr.slice(0, 300))
  check('升级保留 UCI 配置（conffiles）', sha256(fs.readFileSync(cfgPath)) === cfgHash)
  check('升级保留用户题库（conffiles）', sha256(fs.readFileSync(bankPath)) === bankHash)
  check('升级保留 state.json', sha256(fs.readFileSync(statePath)) === stateHash)
  check('升级保留 quiz.key', sha256(fs.readFileSync(keyPath)) === keyHash1)
  check('升级覆盖非 conffile 文件（index.html 恢复包内容）', !readText(path.join(rootfs, 'usr/share/kids-remote/www/index.html')).includes('user-tampered'))
  const sysup3 = readText(path.join(rootfs, 'etc/sysupgrade.conf'))
  check('升级后 sysupgrade 行仍为 17 条（不重复）', sysup3 === sysup1, sysup3)

  // 9) prerm：停服务 / disable
  res = runLifecycle(prermPath)
  check('prerm 退出码 0', res.status === 0, res.stderr.slice(0, 200))
  const callsAfterPrerm = lifecycleCalls()
  check('prerm 调用 init.d stop', callsAfterPrerm.includes('stop'), callsAfterPrerm)
  check('prerm 调用 init.d disable', callsAfterPrerm.includes('disable'), callsAfterPrerm)

  // 10) postrm：清理 /run/kids-remote，保留 /etc/kids-remote 与 conffiles
  fs.writeFileSync(path.join(rootfs, 'run/kids-remote/leftover'), 'x\n')
  res = runLifecycle(postrmPath)
  check('postrm 退出码 0', res.status === 0, res.stderr.slice(0, 200))
  check('postrm 递归清理 /run/kids-remote', !fs.existsSync(path.join(rootfs, 'run/kids-remote')))
  check('postrm 保留 /etc/kids-remote（state/CA/key）', fs.existsSync(path.join(rootfs, 'etc/kids-remote')) && fs.existsSync(keyPath))
  check('postrm 保留 conffiles（config/questions）', fs.existsSync(cfgPath) && fs.existsSync(bankPath))

  // 11) IPKG_INSTROOT 守卫：镜像构建阶段不得改动根文件系统
  const guardRoot = path.join(tmpDir, 'guard-rootfs')
  fs.mkdirSync(guardRoot, { recursive: true })
  res = run('sh', [postinstPath], { cwd: tmpDir, env: { KIDS_SIM_ROOT: guardRoot, IPKG_INSTROOT: '/build/root' } })
  check('IPKG_INSTROOT 非空时 postinst 跳过（镜像构建守卫）', res.status === 0 && !fs.existsSync(path.join(guardRoot, 'etc/kids-remote')))

  // 12) 清理
  if (!keep) fs.rmSync(tmpDir, { recursive: true, force: true })
  else console.log('[simulate-install] kept: ' + tmpDir)

  // 汇总
  console.log('\n============================================================')
  console.log(`PASS=${pass} FAIL=${fail} TOTAL=${pass + fail}`)
  console.log('模拟覆盖：安装/权限/conffiles/postinst 幂等/升级保留/prerm/postrm/IPKG_INSTROOT 守卫')
  console.log('未验证：真机 opkg install/upgrade/remove、procd 启停、sysupgrade 保留（需设备）')
  console.log('============================================================')
  if (fail > 0) {
    console.error('失败项：')
    for (const f of failures) console.error(' - ' + f)
    process.exit(1)
  }
}

main()

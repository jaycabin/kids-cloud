#!/usr/bin/env node
// =============================================================================
// router-agent · 无 OpenWrt SDK 的 .ipk 结构构建器
//
// 环境约束：本仓库机器没有 OpenWrt SDK / make / gcc，无法执行官方
// `make package/kids-remote/compile`。本工具用 Node 直接生成 deb 格式的 .ipk
// （OpenWrt opkg 使用的包格式）：
//
//   kids-remote_<version>-<release>_all.ipk = ar 归档 {
//     debian-binary      "2.0\n"
//     control.tar.gz     control / conffiles / postinst / prerm / postrm
//     data.tar.gz        router-agent/files/ → 标准路径（保留可执行位）
//   }
//
// 元数据（Package/Version/Depends/Description/conffiles、postinst 等）从
// router-agent/Makefile 解析，保证与官方 OpenWrt package 定义同源；文件树从
// router-agent/files/ 映射（Makefile install 段安装的就是这些文件）。
// postinst 里的 Make 转义 `$$` 会被还原成 shell 的 `$`。
//
// 产物：router-agent/dist/kids-remote_<version>-<release>_all.ipk（dist/ 已被
// 根 .gitignore 忽略，不入库）。校验用 tools/verify-ipk.mjs。
//
// **注意**：结构可被 opkg 解析 ≠ 真机安装验证；真机 opkg install / procd 启动 /
// nftables 行为仍属于「未验证项」（见 README §14.1 与 §15）。
// =============================================================================
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AGENT_DIR = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(AGENT_DIR, '..')
const FILES_DIR = path.join(AGENT_DIR, 'files')
const DIST_DIR = path.join(AGENT_DIR, 'dist')
const MAKEFILE = path.join(AGENT_DIR, 'Makefile')

const log = (msg) => console.log('[build-ipk] ' + msg)
const fail = (msg) => {
  console.error('[build-ipk] ERROR: ' + msg)
  process.exit(1)
}

// ---------------------------------------------------------------------------
// Makefile 解析（元数据与官方 package 定义同源）
// ---------------------------------------------------------------------------
function readMakefile() {
  if (!fs.existsSync(MAKEFILE)) fail('Makefile not found: ' + MAKEFILE)
  return fs.readFileSync(MAKEFILE, 'utf8')
}
function mkVar(text, name) {
  const m = text.match(new RegExp(`^${name}\\s*:=\\s*(.*)$`, 'm'))
  return m ? m[1].trim() : ''
}
/** 取 `define Package/kids-remote/<name>` … `endef` 块，还原 Make 转义的 `$$`。 */
function mkBlock(text, name) {
  const marker = `define Package/kids-remote/${name}`
  const start = text.indexOf(marker)
  if (start < 0) return ''
  const after = text.indexOf('\n', start)
  const end = text.indexOf('\nendef', after)
  if (end < 0) fail(`unterminated define block: ${name}`)
  return text
    .slice(after + 1, end)
    .split('\n')
    .map((line) => line.replace(/^\t/, ''))
    .join('\n')
    .replace(/\$\$/g, '$')
    .replace(/\s+$/, '')
}
function parseDepends(text) {
  const m = text.match(/^\s*DEPENDS:=(.*)$/m)
  if (!m) return ['libc']
  const deps = m[1]
    .split(/\s+/)
    .filter(Boolean)
    .map((d) => d.replace(/^\+/, ''))
  return ['libc', ...deps]
}

// ---------------------------------------------------------------------------
// 文件树 → data 条目（router-agent/files/ 映射到 /）
// ---------------------------------------------------------------------------
const PATH_MODE_OVERRIDES = new Map([
  // OpenWrt Makefile 用 INSTALL_CONF 安装 UCI 配置：0600（含 secret 的占位符）
  ['/etc/config/kids-remote', 0o600],
  // 题库含答案：只允许 root 读（0600），与 Makefile INSTALL_CONF 一致
  ['/etc/kids-remote/questions.json', 0o600],
])

function walkFiles(dir, prefix = '') {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(dir, entry.name)
    const rel = (prefix ? prefix + '/' : '') + entry.name
    if (entry.isDirectory()) {
      out.push({ path: '/' + rel, type: 'dir', abs })
      out.push(...walkFiles(abs, rel))
    } else if (entry.isFile()) {
      out.push({ path: '/' + rel, type: 'file', abs })
    } else {
      fail('unsupported file type (symlink?) in files/: ' + abs)
    }
  }
  return out
}

function dataEntries() {
  const entries = walkFiles(FILES_DIR)
  for (const e of entries) {
    if (e.type === 'dir') {
      e.mode = 0o755
      continue
    }
    const st = fs.statSync(e.abs)
    if (PATH_MODE_OVERRIDES.has(e.path)) e.mode = PATH_MODE_OVERRIDES.get(e.path)
    else if (st.mode & 0o111) e.mode = 0o755
    else e.mode = 0o644
    e.content = fs.readFileSync(e.abs)
    e.size = e.content.length
  }
  // 补齐所有父目录条目
  const dirSet = new Set(entries.filter((e) => e.type === 'dir').map((e) => e.path))
  for (const e of entries) {
    let p = path.posix.dirname(e.path)
    while (p !== '/' && !dirSet.has(p)) {
      dirSet.add(p)
      entries.push({ path: p, type: 'dir', mode: 0o755 })
      p = path.posix.dirname(p)
    }
  }
  entries.sort((a, b) => (a.path === b.path ? 0 : a.path < b.path ? -1 : 1))
  return entries
}

// ---------------------------------------------------------------------------
// ustar tar 写入（纯 Node，无外部依赖）
// ---------------------------------------------------------------------------
const SOURCE_DATE_EPOCH = Number(process.env.SOURCE_DATE_EPOCH || 1765500000) // 2026-12-12

function tarHeader({ name, mode, size, type = '0', mtime = SOURCE_DATE_EPOCH }) {
  const buf = Buffer.alloc(512, 0)
  let shortName = name
  let prefix = ''
  if (Buffer.byteLength(name) > 100) {
    // 拆分 prefix/name（ustar 规则：在 / 处拆，prefix<=155, name<=100）
    const idx = name.lastIndexOf('/', 100)
    if (idx <= 0) fail('path too long for ustar: ' + name)
    shortName = name.slice(idx + 1)
    prefix = name.slice(0, idx)
    if (Buffer.byteLength(prefix) > 155 || Buffer.byteLength(shortName) > 100) fail('path too long: ' + name)
  }
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0'
  buf.write(shortName, 0, 100, 'utf8')
  buf.write(oct(mode & 0o7777, 8), 100, 8, 'ascii')
  buf.write(oct(0, 8), 108, 8, 'ascii') // uid
  buf.write(oct(0, 8), 116, 8, 'ascii') // gid
  buf.write(oct(type === '0' ? size : 0, 12), 124, 12, 'ascii')
  buf.write(oct(mtime >>> 0, 12), 136, 12, 'ascii')
  buf.write('        ', 148, 8, 'ascii') // chksum 先填空格
  buf.write(type, 156, 1, 'ascii')
  buf.write('ustar\0', 257, 6, 'ascii')
  buf.write('00', 263, 2, 'ascii')
  buf.write('root', 265, 32, 'ascii')
  buf.write('root', 297, 32, 'ascii')
  buf.write(oct(0, 8), 329, 8, 'ascii') // devmajor
  buf.write(oct(0, 8), 337, 8, 'ascii') // devminor
  buf.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += buf[i]
  buf.write(oct(sum, 8), 148, 8, 'ascii')
  return buf
}

function tarPad(len) {
  const rem = len % 512
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem, 0)
}

function buildTar(entries) {
  const chunks = []
  // deb/OpenWrt 习惯：tar 内路径形如 "./xxx"（data.tar.gz），control 用 "./control"
  const norm = (p) => (p === '/' ? './' : '.' + p)
  for (const e of entries) {
    const name = norm(e.path)
    if (e.type === 'dir') {
      const nm = name.endsWith('/') ? name : name + '/'
      chunks.push(tarHeader({ name: nm, mode: e.mode ?? 0o755, size: 0, type: '5' }))
    } else {
      chunks.push(tarHeader({ name, mode: e.mode, size: e.content.length, type: '0' }))
      chunks.push(e.content)
      chunks.push(tarPad(e.content.length))
    }
  }
  chunks.push(Buffer.alloc(1024, 0)) // 两个全零块结束
  return Buffer.concat(chunks)
}

// ---------------------------------------------------------------------------
// ar 归档写入
// ---------------------------------------------------------------------------
function arMember(name, data) {
  const header = Buffer.alloc(60, 0x20)
  header.write(name.padEnd(16, ' '), 0, 16, 'ascii')
  header.write(String(SOURCE_DATE_EPOCH).padEnd(12, ' '), 16, 12, 'ascii')
  header.write('0'.padEnd(6, ' '), 28, 6, 'ascii')
  header.write('0'.padEnd(6, ' '), 34, 6, 'ascii')
  header.write('100644'.padEnd(8, ' '), 40, 8, 'ascii')
  header.write(String(data.length).padEnd(10, ' '), 48, 10, 'ascii')
  header.write('`\n', 58, 2, 'ascii')
  const pad = data.length % 2 === 1 ? Buffer.from('\n') : Buffer.alloc(0)
  return Buffer.concat([header, data, pad])
}
function buildAr(members) {
  const chunks = [Buffer.from('!<arch>\n', 'ascii')]
  for (const m of members) chunks.push(arMember(m.name, m.data))
  return Buffer.concat(chunks)
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
function main() {
  const mk = readMakefile()
  const name = mkVar(mk, 'PKG_NAME') || 'kids-remote'
  const version = mkVar(mk, 'PKG_VERSION') || '0.0.0'
  const release = mkVar(mk, 'PKG_RELEASE') || '1'
  const maintainer = mkVar(mk, 'PKG_MAINTAINER') || 'kids-cloud project'
  const license = mkVar(mk, 'PKG_LICENSE') || ''
  const title = (mk.match(/^\s*TITLE:=(.*)$/m) || [, ''])[1].trim()
  const depends = parseDepends(mk)
  const conffiles = mkBlock(mk, 'conffiles')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (conffiles.length === 0) fail('Makefile conffiles block is empty')
  const postinst = mkBlock(mk, 'postinst')
  const prerm = mkBlock(mk, 'prerm')
  const postrm = mkBlock(mk, 'postrm')
  if (!postinst || !prerm) fail('Makefile postinst/prerm blocks missing')
  const description = mkBlock(mk, 'description') || title

  const entries = dataEntries()
  const installed = entries.filter((e) => e.type === 'file').map((e) => e.path)
  const required = ['/etc/config/kids-remote', '/etc/init.d/kids-remote', '/usr/lib/kids-remote/agent.sh']
  for (const req of required) {
    if (!fs.existsSync(path.join(FILES_DIR, req))) fail(`required source file missing: router-agent/files${req}`)
  }

  const descLines = description
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const controlLines = [
    `Package: ${name}`,
    `Version: ${version}-${release}`,
    'Architecture: all',
    `Maintainer: ${maintainer}`,
    'Section: net',
    'Priority: optional',
    `Depends: ${depends.join(', ')}`,
    `Description: ${descLines[0] || title || name}`,
    // deb822 多行 Description：续行以一个空格开头
    ...descLines.slice(1).map((l) => ' ' + l),
  ]
  const controlFull = controlLines.join('\n') + '\n'

  const scriptBody = (body) => {
    const trimmed = body.replace(/^\s*\n/, '')
    return (trimmed.startsWith('#!') ? '' : '#!/bin/sh\n') + trimmed.replace(/\s+$/, '') + '\n'
  }
  const controlEntries = [
    { path: '/control', type: 'file', mode: 0o644, content: Buffer.from(controlFull, 'utf8') },
    { path: '/conffiles', type: 'file', mode: 0o644, content: Buffer.from(conffiles.join('\n') + '\n', 'utf8') },
    { path: '/postinst', type: 'file', mode: 0o755, content: Buffer.from(scriptBody(postinst), 'utf8') },
    { path: '/prerm', type: 'file', mode: 0o755, content: Buffer.from(scriptBody(prerm), 'utf8') },
    { path: '/postrm', type: 'file', mode: 0o755, content: Buffer.from(scriptBody(postrm), 'utf8') },
  ]

  const dataEntriesWithRoot = [{ path: '/', type: 'dir', mode: 0o755 }, ...entries]
  const dataTar = zlib.gzipSync(buildTar(dataEntriesWithRoot), { level: 9 })
  const controlTar = zlib.gzipSync(buildTar(controlEntries), { level: 9 })
  const ipk = buildAr([
    { name: 'debian-binary', data: Buffer.from('2.0\n', 'utf8') },
    { name: 'control.tar.gz', data: controlTar },
    { name: 'data.tar.gz', data: dataTar },
  ])

  fs.mkdirSync(DIST_DIR, { recursive: true })
  // 清掉旧产物，保证 dist/ 下只有一个当前版本的 .ipk（避免 verify 误读陈旧包）
  for (const stale of fs.readdirSync(DIST_DIR)) {
    if (stale.endsWith('.ipk')) fs.rmSync(path.join(DIST_DIR, stale), { force: true })
  }
  const outName = `${name}_${version}-${release}_all.ipk`
  const outPath = path.join(DIST_DIR, outName)
  fs.writeFileSync(outPath, ipk)
  const sha = crypto.createHash('sha256').update(ipk).digest('hex')

  log(`built ${path.relative(REPO_ROOT, outPath)}`)
  log(`size=${ipk.length} bytes sha256=${sha}`)
  log(`package=${name} version=${version}-${release} arch=all files=${installed.length}`)
  log(`depends=${depends.join(', ')}`)
  log('next: node tools/verify-ipk.mjs   (结构校验；真机 opkg install 仍属未验证项)')
}

main()

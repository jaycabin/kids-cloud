#!/usr/bin/env node
// =============================================================================
// router-e2e · 真实 MQTT broker 端到端联调（无 docker / 无 OpenWrt / 无真机）
//
// 组成：
//   * aedes 1.0.2：本地真实 MQTT 3.1.1 broker（127.0.0.1 临时端口，明文 TCP）
//   * tests/router-e2e/shims/{mosquitto_sub,mosquitto_pub}：Node 参数兼容 shim，
//     内部用 mqtt.js 连 aedes；把它们放进 PATH 后**原样运行**
//     router-agent/files/usr/lib/kids-remote/agent.sh
//   * uci/jsonfilter/nft/logger/ntpd/sleep 仍用 router-agent/tests/mocks 的桩
//     （与 ts/router-e2e 的单元测试同一套 mock）
//   * 测试中的「家长 APP」用 mqtt.js 直连 broker，模拟下发 cmd / 收 result / 收 status
//
// 覆盖（契约 A19/A20 端侧部分）：
//   1. agent 上线：retained online、只订阅精确主题 kids/{id}/cmd（无 +/#）
//   2. 正常指令闭环：APP 发 cmd → agent 校验/执行（mock nft 记录）→ cmd/result
//      QoS1 不 retain，APP 收到且 id 配对、device_id 正确
//   3. P0 回归：发布 clientid != 长连接 clientid；连续 3 条 result 后订阅仍存活、
//      还能收下一条 cmd、期间无虚假 LWT offline
//   4. 非法指令：未知 action 1002、ts 偏差 1003、注入参数 1001，均不执行（nft 无新增）
//   5. 异常崩溃：kill -9 整个 agent 进程组 → aedes 侧 retained offline（LWT）；
//      重启 → retained online 恢复；重启后指令仍可执行
//   6. 优雅停机：SIGTERM → agent 显式发 retained offline 后退出
//
// 与真机/真 EMQX 的差异（详见 README.md）：明文 TCP（无 TLS/8883/CF 灰云）；
// aedes 的不存在认证/ACL 校验（真 EMQX 由 bind-api /mqtt/auth /mqtt/acl 回调判定）；
// aedes 无 $SYS/共享订阅/集群；nft/uci 为桩，不是真内核规则。
//
// 运行：cd tests/router-e2e && npm i && npm test（退出码 0 = 全绿）
// =============================================================================
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import mqtt from 'mqtt'
import { Aedes } from 'aedes'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const AGENT_DIR = path.join(REPO_ROOT, 'router-agent')
const AGENT = path.join(AGENT_DIR, 'files/usr/lib/kids-remote/agent.sh')
const LIB_DIR = path.join(AGENT_DIR, 'files/usr/lib/kids-remote')
const ACTION_DIR = path.join(LIB_DIR, 'actions.d')
const SHARE_DIR = path.join(AGENT_DIR, 'files/usr/share/kids-remote')
const SHIMS = path.join(HERE, 'shims')
const MOCKS = path.join(AGENT_DIR, 'tests/mocks')

const DEVICE = 'KIDS-E2E01'
const CMD_TOPIC = `kids/${DEVICE}/cmd`
const RESULT_TOPIC = `kids/${DEVICE}/cmd/result`
const STATUS_TOPIC = `kids/${DEVICE}/status`

// ---------------------------------------------------------------------------
// 断言/等待
// ---------------------------------------------------------------------------
const results = []
let failed = 0
function check(name, cond, detail) {
  const ok = !!cond
  results.push({ name, ok, detail: renderDetail(detail) })
  if (ok) console.log('[ok]   ' + name)
  else {
    failed++
    console.error('[FAIL] ' + name + (detail === undefined ? '' : ' — ' + renderDetail(detail)))
  }
}
function renderDetail(d) {
  if (d === undefined) return undefined
  try {
    const s = typeof d === 'string' ? d : JSON.stringify(d)
    return s.length > 400 ? s.slice(0, 400) + '…' : s
  } catch {
    return String(d)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(fn, { timeout = 8000, interval = 50, label = 'condition' } = {}) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 >= timeout) return null
    await sleep(interval)
  }
}

// ---------------------------------------------------------------------------
// 环境（UCI 配置 / dirs / mock 日志）
// ---------------------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kids-router-e2e-'))
const runDir = path.join(tmp, 'run')
const stateDir = path.join(tmp, 'state')
fs.mkdirSync(runDir, { recursive: true })
fs.mkdirSync(stateDir, { recursive: true })
const nftLog = path.join(tmp, 'nft.log')
const loggerLog = path.join(tmp, 'logger.log')
const sleepLog = path.join(tmp, 'sleep.log')
const subArgvLog = path.join(tmp, 'sub-argv.log')
const uciFile = path.join(tmp, 'kids-remote.config')
const caFile = path.join(tmp, 'client-ca.crt')
const stateFile = path.join(stateDir, 'state.json')
const whitelistFile = path.join(stateDir, 'whitelist.txt')

fs.writeFileSync(caFile, 'TEST PLACEHOLDER CA (router-e2e, not a real certificate)\n')
fs.writeFileSync(
  uciFile,
  `config agent 'main'
	option enabled '1'
	option mqtt_host 'broker.e2e.test'
	option mqtt_port '8883'
	option tls_version 'tlsv1.2'
	option ca_file '${caFile}'
	option device_id '${DEVICE}'
	option clientid 'dev:${DEVICE}'
	option pub_clientid ''
	option username 'dev:${DEVICE}'
	option secret 'router-e2e-placeholder-secret-not-real'
	option keepalive '45'
	option backoff_min '1'
	option backoff_max '5'
	option auth_backoff_min '30'
	option auth_backoff_max '300'
	option quiz_enabled '0'
	option quiz_unlock_minutes '3'
	option max_unlock_minutes '60'
	option quiz_whitelist '203.0.113.0/24 2001:db8::/32'
	option cmd_whitelist 'quiz.enable quiz.disable quiz.unlock quiz.extend net.block net.allow net.whitelist.set'
	option result_qos '1'
`,
)

let broker
let server
let brokerUrl
let appClient
const appMessages = []
const brokerState = {
  clients: new Map(), // clientId -> { username, connectedAt }
  disconnects: [],
  subscriptions: [],
  publishes: [],
}

function buildAgentEnv() {
  const env = { ...process.env }
  for (const k of Object.keys(env)) {
    if (k.startsWith('KIDS_') || k.startsWith('MOCK_')) delete env[k]
  }
  Object.assign(env, {
    PATH: `${SHIMS}:${MOCKS}:${process.env.PATH}`,
    ROUTER_E2E_MQTT_URL: brokerUrl,
    KIDS_LIB_DIR: LIB_DIR,
    KIDS_ACTION_DIR: ACTION_DIR,
    KIDS_SHARE_DIR: SHARE_DIR,
    KIDS_RUN_DIR: runDir,
    KIDS_STATE_DIR: stateDir,
    KIDS_NFT_DIR: path.join(runDir, 'nft'),
    KIDS_STATE_FILE: stateFile,
    KIDS_WHITELIST_FILE: whitelistFile,
    KIDS_CONFIG_FILE: uciFile,
    KIDS_LOG_STDERR: '0',
    MOCK_UCI_CONFIG: uciFile,
    MOCK_NFT_LOG: nftLog,
    MOCK_LOGGER_LOG: loggerLog,
    MOCK_SLEEP_LOG: sleepLog,
    MOCK_ARGV_LOG: subArgvLog,
  })
  return env
}

const agentProcs = []
function spawnAgentProcs(label) {
  const logPath = path.join(tmp, `agent-${label}.log`)
  const out = fs.openSync(logPath, 'a')
  const child = spawn('sh', [AGENT], {
    env: buildAgentEnv(),
    detached: true,
    stdio: ['ignore', out, out],
  })
  const proc = { label, child, logPath, exited: false, exitCode: null }
  child.on('exit', (code, signal) => {
    proc.exited = true
    proc.exitCode = code
    proc.signal = signal
  })
  agentProcs.push(proc)
  return proc
}
async function waitAgentExit(proc, timeout = 8000) {
  return waitUntil(() => proc.exited, { timeout, label: 'agent exit ' + proc.label })
}
function killAgentGroup(proc, signal = 'SIGKILL') {
  try {
    process.kill(-proc.child.pid, signal)
  } catch {
    /* already gone */
  }
}
function shutdownAll() {
  for (const p of agentProcs) {
    if (!p.exited) killAgentGroup(p, 'SIGKILL')
  }
}
function tailAgentLog(proc) {
  try {
    const lines = fs.readFileSync(proc.logPath, 'utf8').trim().split('\n')
    return lines.slice(-25).join('\n')
  } catch {
    return '(no log)'
  }
}

// ---------------------------------------------------------------------------
// broker / APP 客户端
// ---------------------------------------------------------------------------
async function startBroker() {
  broker = await Aedes.createBroker({})
  broker.on('client', (c) => {
    brokerState.clients.set(c.id, { username: c.username, at: Date.now() })
  })
  broker.on('clientDisconnect', (c) => brokerState.disconnects.push(c.id))
  broker.on('clientError', (c, err) => {
    brokerState.clients.delete(c.id)
    brokerState.disconnects.push(c.id)
    void err
  })
  broker.on('subscribe', (subs, client) => {
    brokerState.subscriptions.push({
      clientId: client && client.id,
      topics: subs.map((s) => s.topic),
      at: Date.now(),
    })
  })
  broker.on('publish', (packet, client) => {
    brokerState.publishes.push({
      topic: packet.topic,
      payload: packet.payload.toString('utf8'),
      retain: !!packet.retain,
      qos: packet.qos,
      clientId: client && client.id,
      at: Date.now(),
    })
  })
  server = net.createServer(broker.handle)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  brokerUrl = `mqtt://127.0.0.1:${server.address().port}`
  console.log('aedes broker listening on ' + brokerUrl)
}

async function connectApp() {
  appClient = await mqtt.connectAsync(brokerUrl, {
    clientId: 'app:e2e:' + Math.random().toString(16).slice(2, 10),
    username: 'usr:e2e',
    password: 'e2e-parent-password',
    clean: true,
    reconnectPeriod: 0,
    connectTimeout: 5000,
  })
  appClient.on('message', (topic, payload, packet) => {
    appMessages.push({ topic, payload: payload.toString('utf8'), retain: !!packet.retain })
  })
  await new Promise((resolve, reject) =>
    appClient.subscribe([STATUS_TOPIC, RESULT_TOPIC], { qos: 1 }, (err) => (err ? reject(err) : resolve())),
  )
}

function appMessagesFor(topic) {
  return appMessages.filter((m) => m.topic === topic)
}
function parseJson(s) {
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}
async function waitAppMessage(topic, predicate, timeout = 8000) {
  return waitUntil(
    () => appMessagesFor(topic).find((m) => predicate(parseJson(m.payload) || {}) || predicate(m)),
    { timeout, label: `message ${topic}` },
  )
}
async function waitStatus(predicate, timeout = 8000) {
  return waitUntil(() => appMessagesFor(STATUS_TOPIC).find((m) => predicate(parseJson(m.payload) || {})), {
    timeout,
    label: 'status message',
  })
}
/** 等 agent 的长连接完成精确订阅（agent 先发 online 再起订阅，APP 必须等 SUBACK 再发 cmd）。 */
async function waitDeviceSubscribed(afterIndex = 0, timeout = 12000) {
  return waitUntil(
    () =>
      brokerState.subscriptions
        .slice(afterIndex)
        .find((s) => s.clientId === `dev:${DEVICE}` && s.topics.length === 1 && s.topics[0] === CMD_TOPIC),
    { timeout, label: 'device SUBACK' },
  )
}

/** 只匹配 afterIndex 之后新到达的 status（避免匹配历史 retained/旧 online 消息）。 */
async function waitNewStatus(afterIndex, predicate, timeout = 12000) {
  return waitUntil(
    () =>
      appMessagesFor(STATUS_TOPIC)
        .slice(afterIndex)
        .find((m) => predicate(parseJson(m.payload) || {})),
    { timeout, label: 'new status message' },
  )
}

/** 新开一条临时连接读取 retained 消息（验证 broker 侧真的存了 retain）。 */
async function retainedSnapshot(topic, timeout = 5000) {
  const c = await mqtt.connectAsync(brokerUrl, {
    clientId: 'e2e-retained:' + Math.random().toString(16).slice(2, 10),
    clean: true,
    reconnectPeriod: 0,
    connectTimeout: 5000,
  })
  try {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), timeout)
      c.on('message', (t, payload, packet) => {
        if (t !== topic) return
        clearTimeout(timer)
        resolve({ payload: payload.toString('utf8'), retain: !!packet.retain })
      })
      c.subscribe(topic, { qos: 1 })
    })
  } finally {
    await new Promise((r) => c.end(true, {}, r))
  }
}

// ---------------------------------------------------------------------------
// 指令辅助
// ---------------------------------------------------------------------------
let idSeq = 0
function nextId() {
  idSeq++
  return (Date.now().toString(16) + idSeq.toString(16).padStart(12, '0')).slice(0, 16).padEnd(16, '0')
}
function buildCmd({ action, params = {}, id = nextId(), ts, ttl = 30 }) {
  const obj = { v: 1, id, action, params, ttl }
  if (ts !== undefined) obj.ts = ts
  else obj.ts = Math.floor(Date.now() / 1000)
  return obj
}
async function publishCmd(cmd) {
  await new Promise((resolve, reject) =>
    appClient.publish(CMD_TOPIC, JSON.stringify(cmd), { qos: 1, retain: false }, (err) =>
      err ? reject(err) : resolve(),
    ),
  )
  return cmd.id
}
async function sendCmdExpectResult(cmd, { timeout = 8000 } = {}) {
  const id = await publishCmd(cmd)
  const msg = await waitAppMessage(RESULT_TOPIC, (j) => j && j.id === id, timeout)
  return msg ? { id, result: parseJson(msg.payload), msg } : { id, result: null, msg: null }
}

// ---------------------------------------------------------------------------
// mock 状态读取
// ---------------------------------------------------------------------------
function readFileSafe(p) {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}
function nftApplyCount() {
  return (readFileSafe(nftLog).match(/^nft-f /gm) || []).length
}
function readState() {
  const raw = readFileSafe(stateFile)
  return raw ? JSON.parse(raw) : null
}
function activeRuleset() {
  return readFileSafe(path.join(runDir, 'nft/active.nft'))
}
function loggerContains(needle) {
  return readFileSafe(loggerLog).includes(needle)
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  await startBroker()
  await connectApp()

  // --- 1) 启动 agent：retained online + 精确订阅 -----------------------------
  const subIdxRun1 = brokerState.subscriptions.length
  let agent = spawnAgentProcs('run1')
  const online1 = await waitStatus((s) => s.online === true, 12000)
  if (!online1) {
    check('agent starts and publishes online=true', false, null)
    console.error('--- agent log ---\n' + tailAgentLog(agent))
    return
  }
  check('agent starts and publishes online=true', true)
  const onlineSnap = await retainedSnapshot(STATUS_TOPIC)
  check('online status is retained at broker (retain=true on fresh subscribe)', onlineSnap && onlineSnap.retain === true, onlineSnap)
  check('online payload has device_id/fw/ts', !!(online1.payload && parseJson(online1.payload).device_id === DEVICE && parseJson(online1.payload).fw), parseJson(online1.payload))

  const exactSub = await waitDeviceSubscribed(subIdxRun1)
  check('device subscribes exact topic kids/{id}/cmd (wait for SUBACK)', !!exactSub, brokerState.subscriptions)
  const anyWildcard = brokerState.subscriptions.some((s) => s.topics.some((t) => t.includes('+') || t.includes('#')))
  check('no wildcard subscription (#/+/$share/$SYS) from any client', !anyWildcard)
  check('device clientid is dev:{id} (contract §2.1)', brokerState.clients.has(`dev:${DEVICE}`), [...brokerState.clients.keys()])

  // --- 2) 正常指令闭环 -------------------------------------------------------
  const unlock = await sendCmdExpectResult(buildCmd({ action: 'quiz.unlock', params: { minutes: 3 } }))
  check('APP cmd quiz.unlock -> result received (id paired)', !!unlock.result && unlock.result.id === unlock.id, unlock)
  check('result code=0 and device_id correct', unlock.result && unlock.result.code === 0 && unlock.result.device_id === DEVICE, unlock.result)
  const resultPubs = brokerState.publishes.filter((p) => p.topic === RESULT_TOPIC)
  check(
    'result published QoS1, retain=false (contract §3.1)',
    resultPubs.length > 0 && resultPubs.every((p) => p.qos === 1 && p.retain === false),
    resultPubs.map((p) => ({ qos: p.qos, retain: p.retain })),
  )
  check(
    'result published by one-shot pub clientid (bare device_id), not long-lived dev:{id}',
    resultPubs.length > 0 && resultPubs[resultPubs.length - 1].clientId === DEVICE && resultPubs.every((p) => p.clientId !== `dev:${DEVICE}`),
    resultPubs.map((p) => p.clientId),
  )
  const state1 = readState()
  check('agent executed action: state.json -> unlocked', state1 && state1.state === 'unlocked', state1)
  const rules1 = activeRuleset()
  check('agent applied allow ruleset (no drop rule) for unlocked', rules1.includes('add table inet kids_remote') && !rules1.includes(' forward drop'), rules1.slice(0, 200))

  // --- 3) P0 回归：连续 result 发布不踢订阅 ----------------------------------
  const resultCountBefore = resultPubs.length
  let p0Ok = true
  for (let i = 0; i < 3; i++) {
    const r = await sendCmdExpectResult(buildCmd({ action: 'quiz.extend', params: { minutes: 1 } }))
    if (!r.result || r.result.code !== 0) p0Ok = false
    await sleep(80)
    if (!brokerState.clients.has(`dev:${DEVICE}`) || brokerState.disconnects.includes(`dev:${DEVICE}`)) p0Ok = false
  }
  const resultPubsNow = brokerState.publishes.filter((p) => p.topic === RESULT_TOPIC)
  check('P0 regression: 3 result publishes, subscription session never disconnected', p0Ok && !brokerState.disconnects.includes(`dev:${DEVICE}`), {
    disconnects: brokerState.disconnects,
  })
  check('P0 regression: all 3 results delivered (id paired, code=0)', resultPubsNow.length === resultCountBefore + 3, {
    before: resultCountBefore,
    now: resultPubsNow.length,
  })
  check('no spurious online:false while subscription alive', !appMessagesFor(STATUS_TOPIC).some((m) => (parseJson(m.payload) || {}).online === false))
  // 订阅仍可用：再发一条 cmd 必须能收到 result
  const afterP0 = await sendCmdExpectResult(buildCmd({ action: 'net.block' }))
  check('subscription still functional after 3 result publishes (cmd->result)', !!afterP0.result && afterP0.result.code === 0, afterP0.result)
  const stateBlocked = readState()
  check('net.block applied: state locked + ruleset contains drop', stateBlocked && stateBlocked.state === 'locked' && activeRuleset().includes(' forward drop'), {
    state: stateBlocked && stateBlocked.state,
  })
  const pubClientSeen = resultPubsNow.some((p) => p.clientId === DEVICE)
  check('pub and sub clientids differ (pub=bare device_id, sub=dev:{id})', pubClientSeen && brokerState.clients.has(`dev:${DEVICE}`), {
    clients: [...brokerState.clients.keys()],
  })

  // --- 4) 非法指令：不执行 + 对应 code --------------------------------------
  const nftBefore = nftApplyCount()
  const badAction = await sendCmdExpectResult(buildCmd({ action: 'system.reboot', params: {} }))
  check('unknown action -> result 1002, command not executed', badAction.result && badAction.result.code === 1002 && nftApplyCount() === nftBefore, badAction.result)
  const skew = await sendCmdExpectResult(buildCmd({ action: 'net.block', params: {}, ts: Math.floor(Date.now() / 1000) - 500 }))
  check('ts skew >120s -> result 1003, command not executed', skew.result && skew.result.code === 1003 && nftApplyCount() === nftBefore, skew.result)
  const inject = await sendCmdExpectResult(
    buildCmd({ action: 'net.whitelist.set', params: { cidr: '1.2.3.4;reboot' } }),
  )
  check('param injection -> result 1001, no nft action', inject.result && inject.result.code === 1001 && nftApplyCount() === nftBefore, inject.result)
  check('injection text never reaches nft/logs', !readFileSafe(nftLog).includes('reboot') && !readFileSafe(loggerLog).includes('reboot'))
  const stateAfterBad = readState()
  check('invalid commands do not change local state', stateAfterBad && stateAfterBad.state === 'locked', stateAfterBad)

  // --- 5) kill -9 -> LWT retained offline；重启 -> online -------------------
  const statusIdxBeforeKill = appMessagesFor(STATUS_TOPIC).length
  const offlineWait = waitNewStatus(statusIdxBeforeKill, (s) => s.online === false, 12000)
  killAgentGroup(agent, 'SIGKILL')
  const exited = await waitAgentExit(agent, 5000)
  check('kill -9 agent process group terminates', !!exited)
  const offlineMsg = await offlineWait
  check('LWT: broker publishes online=false after abrupt kill', !!offlineMsg, offlineMsg && offlineMsg.payload)
  const offlineSnap = await retainedSnapshot(STATUS_TOPIC)
  check('LWT offline is retained at broker (fresh subscribe retain=true)', offlineSnap && offlineSnap.retain === true && (parseJson(offlineSnap.payload) || {}).online === false, offlineSnap)
  check('broker observed long-lived client disconnect', brokerState.disconnects.includes(`dev:${DEVICE}`), brokerState.disconnects)

  const statusIdxBeforeRestart = appMessagesFor(STATUS_TOPIC).length
  const subIdxRun2 = brokerState.subscriptions.length
  const agent2 = spawnAgentProcs('run2')
  const online2 = await waitNewStatus(statusIdxBeforeRestart, (s) => s.online === true, 12000)
  check('restart: agent publishes retained online again', !!online2)
  const onlineSnap2 = await retainedSnapshot(STATUS_TOPIC)
  check('restart: retained online restored at broker', onlineSnap2 && (parseJson(onlineSnap2.payload) || {}).online === true, onlineSnap2)
  const exactSub2 = await waitDeviceSubscribed(subIdxRun2)
  check('restart: device re-subscribes exact cmd topic', !!exactSub2, brokerState.subscriptions)
  const afterRestart = await sendCmdExpectResult(buildCmd({ action: 'quiz.disable', params: {} }))
  check('after restart cmd still executes (quiz.disable -> 0)', afterRestart.result && afterRestart.result.code === 0, afterRestart.result)
  const stateDisabled = readState()
  check(
    'quiz.disable semantics: state unlocked + quiz_enabled=0 (docs/06 §2.1)',
    stateDisabled && stateDisabled.state === 'unlocked' && stateDisabled.quiz_enabled === 0,
    stateDisabled,
  )

  // --- 6) 优雅停机：显式 offline ------------------------------------------
  const statusIdxBeforeTerm = appMessagesFor(STATUS_TOPIC).length
  const gracefulOffline = waitNewStatus(statusIdxBeforeTerm, (s) => s.online === false, 12000)
  agent2.child.kill('SIGTERM')
  const gracefulExit = await waitAgentExit(agent2, 8000)
  check('SIGTERM: agent exits gracefully (code 0)', !!gracefulExit && agent2.exitCode === 0, { code: agent2.exitCode, signal: agent2.signal })
  check('SIGTERM: agent publishes explicit online=false retained', !!(await gracefulOffline))
  const gracefulSnap = await retainedSnapshot(STATUS_TOPIC)
  check('SIGTERM: retained offline at broker', gracefulSnap && (parseJson(gracefulSnap.payload) || {}).online === false, gracefulSnap)
  check('agent log has no secret leak', !readFileSafe(agent.logPath || '').includes('router-e2e-placeholder-secret'))
}

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------
let exitCode = 1
try {
  await main()
} catch (e) {
  failed++
  console.error('[FATAL] ' + (e && e.stack ? e.stack : e))
  for (const p of agentProcs) {
    console.error(`--- agent ${p.label} log ---\n` + tailAgentLog(p))
  }
} finally {
  shutdownAll()
  try {
    if (appClient) await new Promise((r) => appClient.end(true, {}, r))
  } catch {
    /* ignore */
  }
  try {
    if (broker) await new Promise((r) => broker.close(() => r()))
    if (server) await new Promise((r) => server.close(() => r()))
  } catch {
    /* ignore */
  }
  const total = results.length
  const pass = total - failed
  console.log('\n============================================================')
  if (failed === 0 && total > 0) {
    // 全绿时清理临时目录，避免 /tmp 堆积；失败保留现场便于排查
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    console.log(`PASS=${pass} FAIL=${failed} TOTAL=${total}`)
  } else {
    console.log(`PASS=${pass} FAIL=${failed} TOTAL=${total}  (artifacts: ${tmp})`)
  }
  console.log('============================================================')
  exitCode = failed === 0 && total > 0 ? 0 : 1
}
process.exit(exitCode)

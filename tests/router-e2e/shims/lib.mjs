// =============================================================================
// router-e2e · mosquitto CLI shim 公共库
//
// 用 mqtt.js 实现 mosquitto_sub/mosquitto_pub 的「参数兼容层」，让
// router-agent/files/usr/lib/kids-remote/agent.sh 原样运行（真实 MQTT 协议，
// 连本地 aedes broker），只把 TLS/8883 换成 127.0.0.1 明文。
//
// 与真实 mosquitto 客户端的差异（README「与真机差异」）：
//   * 忽略 --cafile/--capath/--tls-version，一律明文 TCP（本机不部署 TLS）
//   * 忽略 -h/-p 的真实取值：若设置 ROUTER_E2E_MQTT_URL 则用它；否则退回 mqtt://-h:-p
//   * 只实现 agent 实际用到的参数子集（见下）；未识别参数按 mosquitto 习惯报错退出
// =============================================================================
import process from 'node:process'
import mqtt from 'mqtt'

export const SHIM_ID = 'router-e2e-mosquitto-shim/1.0'

const SUB_OPTIONS = `Usage: mosquitto_sub [options]

  -h HOST            broker host（e2e 下被 ROUTER_E2E_MQTT_URL 覆盖）
  -p PORT            broker port
  -u USERNAME        username
  -P PASSWORD        password
  -i CLIENTID        client id
  -t TOPIC           topic to subscribe（可重复）
  -q QOS             subscription QoS
  -C COUNT           exit after COUNT messages
  -W SECONDS         message processing timeout
  -v                 print "topic payload"
  -V mqttv311        protocol version
  -k KEEPALIVE       keepalive seconds
  --cafile FILE      (ignored: e2e uses plain TCP)
  --tls-version V    (ignored: e2e uses plain TCP)
  --will-topic TOPIC
  --will-payload PAYLOAD
  --will-qos QoS
  --will-retain
  -d                 debug
  --help`

const PUB_OPTIONS = `Usage: mosquitto_pub [options]

  -h HOST            broker host（e2e 下被 ROUTER_E2E_MQTT_URL 覆盖）
  -p PORT            broker port
  -u USERNAME        username
  -P PASSWORD        password
  -i CLIENTID        client id
  -t TOPIC           topic
  -m MESSAGE         payload
  -q QOS             publish QoS
  -r                 retained
  -V mqttv311        protocol version
  --cafile FILE      (ignored: e2e uses plain TCP)
  --tls-version V    (ignored: e2e uses plain TCP)
  --help`

export function usage(prog) {
  return prog === 'mosquitto_pub' ? PUB_OPTIONS : SUB_OPTIONS
}

/** 解析 mosquitto 风格 argv；未知参数抛错（与 mosquitto 的 invalid input 行为对齐）。 */
export function parseArgs(argv, prog) {
  const out = {
    host: '127.0.0.1',
    port: 1883,
    username: undefined,
    password: undefined,
    clientId: undefined,
    topics: [],
    topic: undefined,
    message: undefined,
    qos: 0,
    retain: false,
    verbose: false,
    count: 0,
    timeoutSec: 0,
    keepalive: 60,
    will: null,
    help: false,
    debug: false,
  }
  const next = (i) => {
    if (i + 1 >= argv.length) throw new Error(`option ${argv[i]} requires an argument`)
    return argv[i + 1]
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    switch (a) {
      case '-h':
      case '--host':
        out.host = next(i)
        i++
        break
      case '-p':
      case '--port':
        out.port = Number(next(i))
        i++
        break
      case '-u':
      case '--username':
        out.username = next(i)
        i++
        break
      case '-P':
      case '--pw':
        out.password = next(i)
        i++
        break
      case '-i':
      case '--id':
        out.clientId = next(i)
        i++
        break
      case '-t':
      case '--topic': {
        const t = next(i)
        i++
        out.topics.push(t)
        if (!out.topic) out.topic = t
        break
      }
      case '-m':
      case '--message':
        out.message = next(i)
        i++
        break
      case '-q':
      case '--qos':
        out.qos = Number(next(i))
        i++
        break
      case '-r':
      case '--retain':
        out.retain = true
        break
      case '-v':
      case '--verbose':
        out.verbose = true
        break
      case '-C':
        out.count = Number(next(i))
        i++
        break
      case '-W':
        out.timeoutSec = Number(next(i))
        i++
        break
      case '-k':
      case '--keepalive':
        out.keepalive = Number(next(i))
        i++
        break
      case '-V':
      case '--protocol-version':
        i++ // mqttv311/mqttv5：shim 统一用 mqtt.js 默认（3.1.1 兼容）
        break
      case '--cafile':
      case '--capath':
      case '--cert':
      case '--key':
      case '--tls-version':
      case '--tls-alpn':
      case '--tls-use-os-certs':
        i++ // e2e 无 TLS
        break
      case '--insecure':
        break
      case '--will-topic':
        out.will = { ...(out.will || {}), topic: next(i) }
        i++
        break
      case '--will-payload':
        out.will = { ...(out.will || {}), payload: next(i) }
        i++
        break
      case '--will-qos':
        out.will = { ...(out.will || {}), qos: Number(next(i)) }
        i++
        break
      case '--will-retain':
        out.will = { ...(out.will || {}), retain: true }
        break
      case '-d':
      case '--debug':
        out.debug = true
        break
      case '--help':
        out.help = true
        break
      default:
        if (a.startsWith('-')) throw new Error(`unknown option ${a}`)
        throw new Error(`unexpected argument ${a}`)
    }
  }
  void prog
  return out
}

/** broker 地址：优先环境变量（harness 注入），否则按 -h/-p 走明文 TCP。 */
export function brokerUrl(opts) {
  if (process.env.ROUTER_E2E_MQTT_URL) return process.env.ROUTER_E2E_MQTT_URL
  return `mqtt://${opts.host}:${opts.port}`
}

export function connectClient(opts, extra = {}) {
  return mqtt.connect(brokerUrl(opts), {
    clientId: opts.clientId || `shim-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
    username: opts.username,
    password: opts.password,
    clean: true,
    keepalive: opts.keepalive || 60,
    reconnectPeriod: 0,
    connectTimeout: 5000,
    ...extra,
  })
}

/** CONNACK 拒绝码 4/5 与 mosquitto_sub/pub 退出码一致；其它错误退 1。 */
export function errorExitCode(err) {
  const rc = err && err.connack && err.connack.returnCode
  return rc === 4 || rc === 5 ? rc : 1
}

/** 同步写 stdout（避免 process.exit 截断 FIFO 输出）。 */
export function writeStdout(text) {
  const buf = Buffer.from(text, 'utf8')
  let off = 0
  while (off < buf.length) off += fsWriteSync(1, buf, off)
}

import fs from 'node:fs'
function fsWriteSync(fd, buf, off) {
  try {
    return fs.writeSync(fd, buf, off)
  } catch (e) {
    if (e.code === 'EAGAIN') return 0
    throw e
  }
}

/** 优雅结束（end(false) 会发 DISCONNECT，因此 broker 不发 LWT）。 */
export function finish(client, code) {
  const done = () => process.exit(code)
  try {
    client.end(false, {}, done)
  } catch {
    done()
  }
  setTimeout(done, 1500).unref() // 兜底，避免回调不触发时挂死
}

/* 路由器管理台 · 前端 */
(() => {
  'use strict'
  const $ = (id) => document.getElementById(id)
  const TOKEN_KEY = 'ow-admin-token'
  let token = sessionStorage.getItem(TOKEN_KEY) || ''
  let stateTimer = null
  let logSource = 'kids'

  const GRADE = {
    g1: '小学一年级', g2: '小学二年级', g3: '小学三年级', g4: '小学四年级', g5: '小学五年级', g6: '小学六年级',
    g7: '初一', g8: '初二', g9: '初三', g10: '高一', g11: '高二', g12: '高三', guest: '访客'
  }

  function toast(text, bad) {
    const el = $('toast')
    el.textContent = text
    el.classList.toggle('bad', !!bad)
    el.classList.remove('hidden')
    clearTimeout(toast._t)
    toast._t = setTimeout(() => el.classList.add('hidden'), 2600)
  }

  async function api(op, data) {
    const headers = { Accept: 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    let body
    if (data !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(data)
    }
    const res = await fetch('cgi-bin/admin?op=' + encodeURIComponent(op), {
      method: data === undefined ? 'GET' : 'POST',
      headers,
      body,
      cache: 'no-store'
    })
    let json = null
    try { json = await res.json() } catch { /* ignore */ }
    if (res.status === 401) {
      logout(true)
      throw new Error('unauthorized')
    }
    if (!json) throw new Error('bad_response')
    if (!json.ok) throw new Error(json.code || 'failed')
    return json
  }

  function logout(silent) {
    token = ''
    sessionStorage.removeItem(TOKEN_KEY)
    if (stateTimer) { clearInterval(stateTimer); stateTimer = null }
    $('shell').classList.add('hidden')
    $('login').classList.remove('hidden')
    if (!silent) toast('已退出')
  }

  function enter() {
    $('login').classList.add('hidden')
    $('shell').classList.remove('hidden')
    loadOverview()
  }

  /* ---------- 概览 ---------- */
  function fmtUptime(sec) {
    sec = Number(sec) || 0
    const d = Math.floor(sec / 86400)
    const h = Math.floor((sec % 86400) / 3600)
    const m = Math.floor((sec % 3600) / 60)
    if (d > 0) return d + ' 天 ' + h + ' 小时'
    if (h > 0) return h + ' 小时 ' + m + ' 分'
    return m + ' 分钟'
  }

  function card(label, value, sub) {
    return '<div class="card"><div class="card-label">' + label + '</div><div class="card-value">' +
      value + '</div>' + (sub ? '<div class="card-sub">' + sub + '</div>' : '') + '</div>'
  }

  async function loadOverview() {
    const [sys, st, net, disk, cloud, online] = await Promise.all([
      api('sys.info'), api('status'), api('net.status'), api('sys.storage'), api('cloud.status'), api('net.online')
    ])
    const memPct = sys.mem_total_mb ? Math.round((sys.mem_used_mb / sys.mem_total_mb) * 100) : 0
    const diskUsed = disk.total_kb ? Math.round((disk.used_kb / disk.total_kb) * 100) : 0
    const cloudText = cloud.connected ? '已连接' : (cloud.host ? '未连接' : '未配置')
    $('overview-cards').innerHTML = [
      card('设备', sys.model || 'OpenWrt', sys.kernel),
      card('固件', sys.fw || '-', 'kids-remote'),
      card('运行时长', fmtUptime(sys.uptime), '负载 ' + (sys.load || '-')),
      card('内存', memPct + '%', sys.mem_used_mb + ' / ' + sys.mem_total_mb + ' MB'),
      card('存储', diskUsed + '%', Math.round(disk.free_kb / 1024) + ' MB 可用'),
      card('LAN', net.lan_ip || '-', 'WAN ' + (net.wan_ip || '未连接')),
      card('在线设备', String(net.clients || 0), 'DHCP 租约'),
      card('云端', cloudText, cloud.host || '未配置中继')
    ].join('')
    $('side-device').textContent = st.device_id || '路由器'
    const onlineOn = !!online.wan_up
    $('online-badge').textContent = onlineOn ? '外网在线' : '外网断开'
    $('online-badge').className = 'badge ' + (onlineOn ? 'ok' : 'gray')
    $('online-cards').innerHTML = [
      card('答题状态', online.state && online.state.state ? online.state.state : '-',
        Number(online.state && online.state.quiz_enabled) === 1 ? '已启用' : '未启用'),
      card('在线设备', String(online.online_clients || 0), 'DHCP 租约'),
      card('阻断 IP', String(online.blocked_ips || 0), '当前名单'),
      card('WAN', online.wan_ip || '未连接', onlineOn ? '默认路由正常' : '无默认路由')
    ].join('')
    $('online-line').textContent = '门户 ' + (Number(online.portal_enabled) === 1 ? '开启' : '关闭') +
      ' · 答题 ' + (Number(online.state && online.state.quiz_enabled) === 1 ? '开启' : '关闭') +
      ' · 外网 ' + (onlineOn ? '在线' : '断开')
    renderState(st.state)
  }

  function renderState(s) {
    const badge = $('state-badge')
    const line = $('state-line')
    if (stateTimer) { clearInterval(stateTimer); stateTimer = null }
    if (!s) { badge.textContent = '-'; line.textContent = '-'; return }
    const enabled = Number(s.quiz_enabled) === 1
    const locked = s.state === 'locked' || s.state === 'answering'
    badge.textContent = !enabled ? '未启用答题' : (s.state === 'unlocked' ? '已放行' : '答题受限')
    badge.className = 'badge ' + (!enabled ? 'gray' : locked ? 'warn' : 'ok')
    const tick = () => {
      if (s.state === 'unlocked' && Number(s.expires_at) > 0) {
        const left = Math.max(0, Math.round(Number(s.expires_at) - Date.now() / 1000))
        line.textContent = left > 0
          ? '已放行，剩余 ' + Math.floor(left / 60) + ' 分 ' + String(left % 60).padStart(2, '0') + ' 秒'
          : '放行已到期，将回到答题受限'
      } else {
        line.textContent = enabled ? '内网设备需要答题后才能上网' : '答题未启用，内网设备直接放行'
      }
    }
    tick()
    stateTimer = setInterval(tick, 1000)
  }

  /* ---------- 网络 ---------- */
  async function loadNetwork() {
    const [net, cl, ifaces] = await Promise.all([api('net.status'), api('clients'), api('net.interfaces')])
    $('net-cards').innerHTML = [
      card('LAN 地址', net.lan_ip || '-'),
      card('WAN 地址', net.wan_ip || '未连接'),
      card('在线设备', String(net.clients || 0))
    ].join('')
    $('iface-body').innerHTML = ifaces.interfaces.map((i) =>
      '<tr><td>' + esc(i.name.toUpperCase()) + '</td><td>' + esc(i.proto || '-') + '</td><td class="mono">' +
      esc(i.ip || '-') + '</td><td><span class="badge ' + (i.up ? 'ok' : 'warn') + '">' +
      (i.up ? '已连接' : '未连接') + '</span></td></tr>'
    ).join('')
    const body = $('clients-body')
    if (!cl.clients.length) {
      body.innerHTML = '<tr><td colspan="3" class="muted">暂无设备</td></tr>'
      return
    }
    body.innerHTML = cl.clients.map((c) =>
      '<tr><td>' + esc(c.hostname) + '</td><td>' + esc(c.ip) + '</td><td class="mono">' + esc(c.mac) + '</td></tr>'
    ).join('')
  }

  /* ---------- Wi-Fi ---------- */
  async function loadWifi() {
    const [w, wc] = await Promise.all([api('wifi.get'), api('wifi.clients')])
    if (!w.present) {
      $('wifi-note').textContent = '当前设备没有无线网卡（虚拟机/软路由），无法在这里修改无线设置。'
      $('wifi-clients').textContent = ''
      $('wifi-form').querySelectorAll('input,button').forEach((el) => { el.disabled = true })
      return
    }
    $('wifi-ssid').value = w.ssid || ''
    $('wifi-key').value = ''
    $('wifi-disabled').checked = !!w.disabled
    $('wifi-note').textContent = '密码' + (w.key_set ? '已设置，留空保持不变。' : '未设置。')
    $('wifi-clients').textContent = '当前无线客户端：' + wc.count + ' 台'
  }

  /* ---------- 答题 ---------- */
  async function loadQuiz() {
    const [q, banks, stat] = await Promise.all([api('quiz.get'), api('quiz.banks'), api('bank.stats')])
    $('quiz-enabled').checked = Number(q.enabled) === 1
    $('quiz-minutes').value = q.unlock_minutes
    $('quiz-round').value = q.per_round
    $('quiz-required').value = q.required
    $('quiz-grade').value = q.default_grade || 'g5'
    renderState(q.state)
    const body = $('bank-body')
    if (!banks.banks.length) {
      body.innerHTML = '<tr><td colspan="3" class="muted">未安装分年级题库，使用全局题库</td></tr>'
    } else {
      body.innerHTML = banks.banks.map((b) =>
        '<tr><td>' + esc(GRADE[b.grade] || b.grade) + '</td><td>' + b.questions +
        '</td><td>' + Math.round(b.bytes / 1024) + ' KB</td></tr>'
      ).join('')
    }
    $('bank-total').textContent = (stat.total || 0) + ' 题'
    $('bank-summary').innerHTML = (stat.banks || []).map((b) =>
      '<div class="stat-chip"><b>' + esc(GRADE[b.grade] || b.grade) + '</b>' +
      '<span>' + b.questions + ' 题 · ' + Math.round(b.bytes / 1024) + ' KB</span>' +
      '<em>' + Object.keys(b.types || {}).filter((k) => b.types[k]).map((k) => k + ':' + b.types[k]).join(' ') + '</em></div>'
    ).join('') || '<p class="muted">暂无年级题库，回退全局题库</p>'
    $('bank-note').textContent = '默认年级 ' + (stat.default_grade || '-') +
      ' · 自定义题库 ' + (Number(stat.customized) === 1 ? '已启用' : '未启用') +
      ' · 导入后门户立即使用该年级库'
  }

  /* ---------- 年级 ---------- */
  async function loadGrades() {
    const g = await api('grade.get')
    const body = $('grades-body')
    if (!g.entries.length) {
      body.innerHTML = '<tr><td colspan="2" class="muted">暂无绑定，使用默认年级</td></tr>'
      return
    }
    body.innerHTML = g.entries.map((e) =>
      '<tr><td class="mono">' + esc(e.key) + '</td><td>' + esc(GRADE[e.grade] || e.grade) + '</td></tr>'
    ).join('')
  }

  /* ---------- 云端 ---------- */
  async function loadCloud() {
    const [c, live] = await Promise.all([api('cloud.get'), api('cloud.status')])
    $('cloud-host').value = c.host || ''
    $('cloud-port').value = c.port || 8883
    $('cloud-device').value = c.device_id || ''
    $('cloud-secret').value = ''
    $('cloud-note').textContent = (live.connected ? '中继已连接。' : (live.host ? '中继未连接。' : '尚未配置中继。')) +
      (c.secret_set ? ' 密钥已设置，留空保持不变。' : ' 尚未下发密钥。')
  }

  /* ---------- 日志 ---------- */
  async function loadLogs() {
    const l = logSource === 'system' ? await api('logs.system') : await api('log.tail')
    $('log-box').textContent = l.log ? l.log : '暂无日志'
    $('log-box').scrollTop = $('log-box').scrollHeight
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ))
  }

  /* ---------- 绑定二维码 ---------- */
  async function loadQr() {
    const img = $('qr-img')
    try {
      const res = await fetch('cgi-bin/admin?op=pair.qr', { headers: { Authorization: 'Bearer ' + token } })
      const data = await res.json()
      if (data && data.ok) $('qr-payload').textContent = data.payload || ''
      const png = await fetch('cgi-bin/admin?op=pair.qr.png', { headers: { Authorization: 'Bearer ' + token } })
      if (png.ok) {
        if (img.dataset.url) URL.revokeObjectURL(img.dataset.url)
        const blob = await png.blob()
        img.dataset.url = URL.createObjectURL(blob)
        img.src = img.dataset.url
        img.style.display = 'block'
      }
    } catch (e) { $('qr-payload').textContent = '二维码加载失败：' + e.message }
    try {
      const bres = await fetch('cgi-bin/admin?op=bind.qr', { headers: { Authorization: 'Bearer ' + token } })
      const bdata = await bres.json()
      $('qr-bind').textContent = bdata && bdata.ok ? ('云端绑定码二维码：' + bdata.payload) : '未配置云端绑定码（产线注入后显示）'
    } catch { /* ignore */ }
  }

  /* ---------- 导航 ---------- */
  const loaders = {
    overview: loadOverview, network: loadNetwork, wifi: loadWifi,
    quiz: loadQuiz, grades: loadGrades, cloud: loadCloud, logs: loadLogs, system: loadQr
  }

  function switchTab(name) {
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === name))
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name))
    if (loaders[name]) loaders[name]().catch((e) => toast('加载失败：' + e.message, true))
  }

  $('nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item')
    if (btn) switchTab(btn.dataset.tab)
  })

  document.querySelectorAll('[data-refresh]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.refresh
      if (loaders[name]) loaders[name]().catch((e) => toast('刷新失败：' + e.message, true))
    })
  })

  document.querySelectorAll('.log-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      logSource = btn.dataset.log
      document.querySelectorAll('.log-tab').forEach((b) => b.classList.toggle('active', b === btn))
      loadLogs().catch((e) => toast('加载失败：' + e.message, true))
    })
  })

  /* ---------- 表单 ---------- */
  let setupMode = false

  function applyAuthMode() {
    $('auth-title').textContent = setupMode ? '首次设置' : '路由器管理'
    $('auth-sub').textContent = setupMode
      ? '设置管理密码（至少 6 位），之后用它登录'
      : '输入管理密码登录'
    $('login-key').placeholder = setupMode ? '新管理密码' : '管理密码'
    $('login-key2').classList.toggle('hidden', !setupMode)
    $('login-btn').textContent = setupMode ? '设置并登录' : '登录'
    $('btn-skip').classList.toggle('hidden', !setupMode)
  }

  async function doPair(key) {
    const res = await fetch('cgi-bin/admin?op=pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key })
    })
    return res.json().catch(() => null)
  }

  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const key = $('login-key').value
    if (!key) { $('login-error').textContent = '请输入密码'; return }
    $('login-btn').disabled = true
    $('login-error').textContent = ''
    try {
      if (setupMode) {
        if ($('login-key2').value !== key) {
          $('login-error').textContent = '两次输入的密码不一致'
          return
        }
        if (key.length < 6) {
          $('login-error').textContent = '密码至少 6 位'
          return
        }
        const res = await fetch('cgi-bin/admin?op=setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: key })
        })
        const data = await res.json().catch(() => null)
        if (!data || !data.ok) {
          $('login-error').textContent = '设置失败（' + ((data && data.code) || 'network') + '）'
          return
        }
        setupMode = false
      }
      const data = await doPair(key)
      if (!data || !data.ok) {
        $('login-error').textContent = data && data.code === 'pair_denied'
          ? '密码不正确'
          : '登录失败（' + ((data && data.code) || 'network') + '）'
        return
      }
      token = data.token
      sessionStorage.setItem(TOKEN_KEY, token)
      $('login-key').value = ''
      $('login-key2').value = ''
      enter()
    } catch {
      $('login-error').textContent = '网络错误，请重试'
    } finally {
      $('login-btn').disabled = false
    }
  })

  $('logout').addEventListener('click', () => logout())

  $('btn-skip').addEventListener('click', async () => {
    try {
      const data = await doPair('')
      if (!data || !data.ok) {
        $('login-error').textContent = '进入失败（' + ((data && data.code) || 'network') + '）'
        return
      }
      token = data.token
      sessionStorage.setItem(TOKEN_KEY, token)
      enter()
    } catch {
      $('login-error').textContent = '网络错误，请重试'
    }
  })

  $('wifi-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const payload = { disabled: $('wifi-disabled').checked ? 1 : 0 }
    if ($('wifi-ssid').value.trim()) payload.ssid = $('wifi-ssid').value.trim()
    if ($('wifi-key').value) payload.key = $('wifi-key').value
    try {
      await api('wifi.set', payload)
      toast('Wi-Fi 设置已保存')
      $('wifi-key').value = ''
      loadWifi()
    } catch (err) { toast('保存失败：' + err.message, true) }
  })

  $('quiz-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    try {
      await api('quiz.set', {
        enabled: $('quiz-enabled').checked ? 1 : 0,
        unlock_minutes: Number($('quiz-minutes').value),
        per_round: Number($('quiz-round').value),
        required: Number($('quiz-required').value),
        default_grade: $('quiz-grade').value
      })
      toast('答题设置已保存')
      loadQuiz()
    } catch (err) { toast('保存失败：' + err.message, true) }
  })

  $('grade-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const payload = { grade: $('grade-value').value }
    const mac = $('grade-mac').value.trim()
    if (mac) payload.mac = mac
    try {
      await api('grade.set', payload)
      toast('年级绑定已保存')
      $('grade-mac').value = ''
      loadGrades()
    } catch (err) { toast('保存失败：' + err.message, true) }
  })

  $('cloud-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const payload = {
      host: $('cloud-host').value.trim(),
      port: Number($('cloud-port').value),
      device_id: $('cloud-device').value.trim()
    }
    if ($('cloud-secret').value) payload.secret = $('cloud-secret').value
    try {
      await api('cloud.set', payload)
      toast('云端配置已保存，正在重连')
      $('cloud-secret').value = ''
    } catch (err) { toast('保存失败：' + err.message, true) }
  })

  $('reboot-btn').addEventListener('click', async () => {
    if (!confirm('确定重启路由器？')) return
    try {
      await fetch('cgi-bin/admin?op=reboot', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: '{}'
      })
      toast('正在重启…')
    } catch { /* reboot drops connection */ }
  })

  $('root-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const pw = $('root-pass').value
    if (pw.length < 6) { toast('密码至少 6 位', true); return }
    try {
      await api('root.pass.set', { password: pw })
      toast('root 密码已设置，可用它登录 LuCI / SSH')
      $('root-pass').value = ''
    } catch (err) { toast('设置失败：' + err.message, true) }
  })

  async function apiRaw(path, text) {
    const res = await fetch('cgi-bin/admin?op=' + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: text
    })
    return res.json().catch(() => null)
  }

  $('bank-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0]
    if (!file) return
    if (file.size > 65536) { $('bank-result').textContent = '文件超过 64KB'; return }
    $('bank-json').value = await file.text()
    $('bank-result').textContent = '已读取 ' + file.name + '（' + file.size + ' 字节），点“校验并导入”'
  })

  $('bank-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const text = $('bank-json').value.trim()
    const grade = $('bank-grade').value
    if (!text) { $('bank-result').textContent = '请先粘贴或选择题库 JSON'; return }
    let parsed
    try { parsed = JSON.parse(text) } catch { $('bank-result').textContent = 'JSON 解析失败，请检查格式'; return }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.questions)) {
      $('bank-result').textContent = '格式不对：需要 {version:1, questions:[...]}'
      return
    }
    $('bank-result').textContent = '导入中…'
    try {
      const data = await apiRaw('bank.import&grade=' + encodeURIComponent(grade), text)
      if (!data || !data.ok) {
        $('bank-result').textContent = '导入失败：' + ((data && data.code) || 'network')
        return
      }
      $('bank-result').textContent = '导入成功：' + data.questions + ' 题，' + data.bytes + ' 字节'
      toast('题库已导入并启用')
      loadQuiz()
    } catch (err) { $('bank-result').textContent = '导入失败：' + err.message }
  })

  $('bank-export').addEventListener('click', async () => {
    const grade = $('bank-grade').value
    try {
      const res = await fetch('cgi-bin/admin?op=bank.export&grade=' + encodeURIComponent(grade), {
        headers: { Authorization: 'Bearer ' + token }
      })
      if (!res.ok) { toast('导出失败：' + res.status, true); return }
      const blob = await res.blob()
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = 'questions.' + grade + '.json'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 3000)
    } catch (err) { toast('导出失败：' + err.message, true) }
  })

  $('qr-refresh').addEventListener('click', () => loadQr().catch((e) => toast('刷新失败：' + e.message, true)))
  $('qr-copy').addEventListener('click', async () => {
    const text = $('qr-payload').textContent || ''
    try { await navigator.clipboard.writeText(text); toast('已复制二维码内容') } catch { window.prompt('复制二维码内容', text) }
  })
  $('qr-download').addEventListener('click', async () => {
    try {
      const res = await fetch('cgi-bin/admin?op=pair.qr.png', { headers: { Authorization: 'Bearer ' + token } })
      if (!res.ok) { toast('下载失败：' + res.status, true); return }
      const blob = await res.blob()
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob); a.download = 'kids-pair.svg'; a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 3000)
    } catch (e) { toast('下载失败：' + e.message, true) }
  })
  $('qr-rotate').addEventListener('click', async () => {
    if (!confirm('换码后旧贴纸二维码和已配对设备 token 全部失效，确定继续？')) return
    try {
      const res = await fetch('cgi-bin/admin?op=pair.rotate', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}' })
      const data = await res.json()
      if (!data || !data.ok) { toast('换码失败：' + ((data && data.code) || res.status), true); return }
      if (data.token) { token = data.token; sessionStorage.setItem(TOKEN_KEY, token) }
      toast('已换码；请重新打印/贴纸')
      loadQr()
    } catch (e) { toast('换码失败：' + e.message, true) }
  })

  $('bank-delete').addEventListener('click', async () => {
    const grade = $('bank-grade').value
    if (!confirm('确定清除 ' + grade + ' 年级题库？')) return
    try {
      const res = await fetch('cgi-bin/admin?op=bank.delete&grade=' + encodeURIComponent(grade), { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}' })
      const data = await res.json()
      if (!data || !data.ok) { $('bank-result').textContent = '清除失败：' + ((data && data.code) || res.status); return }
      toast('已清除 ' + grade + ' 题库')
      loadQuiz()
    } catch (e) { $('bank-result').textContent = '清除失败：' + e.message }
  })

  /* ---------- 启动 ---------- */
  async function boot() {
    if (token) {
      try {
        await api('status')
        enter()
        return
      } catch {
        logout(true)
      }
    }
    try {
      const res = await fetch('cgi-bin/admin?op=setup.status', { cache: 'no-store' })
      const data = await res.json()
      setupMode = !!(data && data.ok && data.needed)
    } catch {
      setupMode = false
    }
    applyAuthMode()
    $('login').classList.remove('hidden')
  }

  boot()
})()

/* 原生高级设置页：防火墙/DHCP/接口/软件包/服务/系统/诊断（不依赖 LuCI） */
(() => {
  'use strict'

  const $ = (id) => document.getElementById(id)
  const token = () => sessionStorage.getItem('ow-admin-token') || ''

  async function api(op, body) {
    const opt = { headers: { Authorization: 'Bearer ' + token() } }
    if (body !== undefined) {
      opt.method = 'POST'
      opt.headers['Content-Type'] = 'application/json'
      opt.body = JSON.stringify(body)
    }
    const res = await fetch('cgi-bin/admin?op=' + op, opt)
    let data = null
    try { data = await res.json() } catch (e) { /* ignore */ }
    if (!res.ok || !data || !data.ok) throw new Error((data && data.code) || ('HTTP ' + res.status))
    return data
  }

  let msgTimer = null
  function msg(text, bad) {
    const el = $('adv-msg')
    if (!el) return
    el.textContent = text
    el.classList.remove('hidden')
    el.classList.toggle('bad', !!bad)
    if (msgTimer) clearTimeout(msgTimer)
    if (!bad) msgTimer = setTimeout(() => el.classList.add('hidden'), 4000)
  }

  function h(tag, cls, text) {
    const el = document.createElement(tag)
    if (cls) el.className = cls
    if (text !== undefined) el.textContent = text
    return el
  }

  function emptyRow(tbody, cols, text) {
    const tr = h('tr')
    const td = h('td', null, text)
    td.colSpan = cols
    tr.appendChild(td)
    tbody.appendChild(tr)
  }

  /* ---------- 防火墙 ---------- */
  async function loadFw() {
    try {
      const d = await api('fw.get')
      const f = d.firewall || {}
      const zones = Array.isArray(f.zones) ? f.zones : []
      $('fw-summary').textContent = '默认策略：入站 ' + (f.input || '-') + ' · 出站 ' + (f.output || '-') + ' · 转发 ' + (f.forward || '-') +
        (zones.length ? '；区域：' + zones.map((z) => z.name + '(' + (z.network || '') + ')').join('、') : '')
      fillZoneSelect('fw-src', zones, 'wan')
      fillZoneSelect('fw-dest', zones, 'lan')
      const tbody = $('fw-redirects')
      tbody.textContent = ''
      const list = Array.isArray(f.redirects) ? f.redirects : []
      if (!list.length) { emptyRow(tbody, 6, '暂无端口转发规则'); return }
      list.forEach((r) => {
        const tr = h('tr')
        tr.appendChild(h('td', null, r.name || '(未命名)'))
        tr.appendChild(h('td', null, r.proto || 'tcp'))
        tr.appendChild(h('td', null, (r.src || '') + ':' + (r.src_dport || '')))
        tr.appendChild(h('td', null, (r.dest || '') + ' ' + (r.dest_ip || '')))
        tr.appendChild(h('td', null, r.dest_port || ''))
        const td = h('td')
        const btn = h('button', null, '删除')
        btn.type = 'button'
        btn.addEventListener('click', async () => {
          if (!confirm('删除转发规则 ' + (r.name || '') + '？')) return
          try { await api('fw.redirect.del', { id: r.id }); msg('已删除转发规则'); loadFw() } catch (e) { msg('删除失败：' + e.message, true) }
        })
        td.appendChild(btn)
        tr.appendChild(td)
        tbody.appendChild(tr)
      })
    } catch (e) { msg('加载防火墙失败：' + e.message, true) }
  }

  function fillZoneSelect(id, zones, fallback) {
    const sel = $(id)
    if (!sel) return
    const names = zones.map((z) => z.name).filter(Boolean)
    if (!names.length) names.push(fallback)
    const cur = sel.value || fallback
    sel.textContent = ''
    names.forEach((n) => {
      const o = h('option', null, n)
      o.value = n
      if (n === cur) o.selected = true
      sel.appendChild(o)
    })
  }

  /* ---------- DHCP ---------- */
  async function loadDhcp() {
    try {
      const d = await api('dhcp.get')
      const c = d.dhcp || {}
      $('dhcp-start').value = c.start || ''
      $('dhcp-limit').value = c.limit || ''
      $('dhcp-lease').value = c.leasetime || ''
      $('dhcp-domain').value = c.domain || ''
      const tbody = $('dhcp-hosts')
      tbody.textContent = ''
      const list = Array.isArray(c.hosts) ? c.hosts : []
      if (!list.length) { emptyRow(tbody, 4, '暂无静态租约'); return }
      list.forEach((x) => {
        const tr = h('tr')
        tr.appendChild(h('td', null, x.name || ''))
        tr.appendChild(h('td', null, x.mac || ''))
        tr.appendChild(h('td', null, x.ip || ''))
        const td = h('td')
        const btn = h('button', null, '删除')
        btn.type = 'button'
        btn.addEventListener('click', async () => {
          if (!confirm('删除静态租约 ' + (x.name || x.mac) + '？')) return
          try { await api('dhcp.host.del', { id: x.id }); msg('已删除静态租约'); loadDhcp() } catch (e) { msg('删除失败：' + e.message, true) }
        })
        td.appendChild(btn)
        tr.appendChild(td)
        tbody.appendChild(tr)
      })
    } catch (e) { msg('加载 DHCP 失败：' + e.message, true) }
  }

  /* ---------- 接口与路由 ---------- */
  async function loadNet() {
    try {
      const d = await api('net.get')
      const lan = d.lan || {}
      $('lan-ip').value = lan.ipaddr || ''
      $('lan-mask').value = lan.netmask || ''
      const addrs = Array.isArray(d.addrs) ? d.addrs : []
      $('net-summary').textContent = 'WAN 协议：' + ((d.wan && d.wan.proto) || '-') + '；当前地址：' + addrs.map((a) => a.iface + ' ' + a.addr).join(' · ')
      $('net-routes').textContent = (Array.isArray(d.routes) ? d.routes : []).join('\n')
    } catch (e) { msg('加载接口失败：' + e.message, true) }
  }

  /* ---------- 软件包 ---------- */
  let pkgCache = []
  async function loadPkg() {
    try {
      const d = await api('pkg.list')
      pkgCache = Array.isArray(d.packages) ? d.packages : []
      renderPkg('')
    } catch (e) { msg('加载软件包失败：' + e.message, true) }
  }

  function renderPkg(filter) {
    const box = $('pkg-list')
    box.textContent = ''
    const f = (filter || '').toLowerCase()
    const list = pkgCache.filter((p) => !f || p.name.toLowerCase().includes(f))
    list.slice(0, 400).forEach((p) => {
      const item = h('span', 'pkg-item')
      item.appendChild(h('span', null, p.name + ' ' + (p.version || '')))
      const btn = h('button', 'danger', '卸载')
      btn.type = 'button'
      btn.addEventListener('click', async () => {
        if (!confirm('卸载软件包 ' + p.name + '？')) return
        try { await api('pkg.remove', { name: p.name }); msg('已卸载 ' + p.name); loadPkg() } catch (e) { msg('卸载失败：' + e.message, true) }
      })
      item.appendChild(btn)
      box.appendChild(item)
    })
    if (!list.length) box.appendChild(h('span', 'muted small', '没有匹配的软件包'))
  }

  /* ---------- 服务 ---------- */
  async function loadSvc() {
    try {
      const d = await api('svc.list')
      const box = $('svc-list')
      box.textContent = ''
      const list = Array.isArray(d.services) ? d.services : []
      list.forEach((s) => {
        const item = h('span', 'pkg-item')
        item.appendChild(h('span', null, s.name + (s.enabled ? ' · 已启用' : ' · 未启用')))
        const btn = h('button', s.enabled ? '' : 'danger', s.enabled ? '禁用' : '启用')
        btn.type = 'button'
        btn.addEventListener('click', async () => {
          try { await api('svc.set', { name: s.name, enabled: s.enabled ? 0 : 1 }); msg((s.enabled ? '已禁用 ' : '已启用 ') + s.name); loadSvc() } catch (e) { msg('操作失败：' + e.message, true) }
        })
        item.appendChild(btn)
        box.appendChild(item)
      })
      if (!list.length) box.appendChild(h('span', 'muted small', '没有服务'))
    } catch (e) { msg('加载服务失败：' + e.message, true) }
  }

  /* ---------- 系统信息 ---------- */
  async function loadSys() {
    try {
      const d = await api('system.get')
      $('sys-hostname').value = d.hostname || ''
      $('sys-timezone').value = d.timezone || ''
      $('sys-zonename').value = d.zonename || ''
      $('sys-ntp').value = d.ntp || ''
      $('sys-info').textContent = '当前时间：' + (d.localtime || '') + ' · 内核：' + (d.kernel || '')
    } catch (e) { msg('加载系统信息失败：' + e.message, true) }
  }

  /* ---------- 绑定事件 ---------- */
  document.querySelectorAll('[data-adv]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const map = { fw: loadFw, dhcp: loadDhcp, net: loadNet, pkg: loadPkg, svc: loadSvc, system: loadSys }
      const fn = map[btn.dataset.adv]
      if (fn) fn()
    })
  })

  $('fw-add').addEventListener('click', async () => {
    try {
      await api('fw.redirect.add', {
        name: $('fw-name').value.trim(), proto: $('fw-proto').value, src: $('fw-src').value, dest: $('fw-dest').value,
        src_dport: $('fw-sport').value.trim(), dest_ip: $('fw-ip').value.trim(), dest_port: $('fw-dport').value.trim()
      })
      $('fw-name').value = ''; $('fw-sport').value = ''; $('fw-ip').value = ''; $('fw-dport').value = ''
      msg('已添加端口转发'); loadFw()
    } catch (e) { msg('添加失败：' + e.message, true) }
  })

  $('dhcp-save').addEventListener('click', async () => {
    try {
      await api('dhcp.set', { start: $('dhcp-start').value, limit: $('dhcp-limit').value, leasetime: $('dhcp-lease').value.trim(), domain: $('dhcp-domain').value.trim() })
      msg('DHCP 设置已保存'); loadDhcp()
    } catch (e) { msg('保存失败：' + e.message, true) }
  })

  $('host-add').addEventListener('click', async () => {
    try {
      await api('dhcp.host.add', { name: $('host-name').value.trim(), mac: $('host-mac').value.trim(), ip: $('host-ip').value.trim() })
      $('host-name').value = ''; $('host-mac').value = ''; $('host-ip').value = ''
      msg('已添加静态租约'); loadDhcp()
    } catch (e) { msg('添加失败：' + e.message, true) }
  })

  $('lan-save').addEventListener('click', async () => {
    if (!confirm('修改 LAN 地址会重载网络，当前页面可能暂时断开，确定继续？')) return
    try {
      await api('net.lan.set', { ip: $('lan-ip').value.trim(), netmask: $('lan-mask').value.trim() })
      msg('LAN 设置已保存，网络重载中')
    } catch (e) { msg('保存失败：' + e.message, true) }
  })

  $('pkg-name').addEventListener('input', () => renderPkg($('pkg-name').value.trim()))
  $('pkg-install').addEventListener('click', async () => {
    const name = $('pkg-name').value.trim()
    if (!name) { msg('请输入包名', true); return }
    msg('正在安装 ' + name + '…')
    try {
      const d = await api('pkg.install', { name })
      msg('安装完成：' + (d.output || name)); loadPkg()
    } catch (e) { msg('安装失败：' + e.message + ($('pkg-name').value ? '' : ''), true) }
  })
  $('pkg-update').addEventListener('click', async () => {
    msg('正在更新软件包列表…')
    try { const d = await api('pkg.update', {}); msg('软件包列表已更新：' + (d.output || 'ok')); loadPkg() } catch (e) { msg('更新失败：' + e.message, true) }
  })

  $('sys-save').addEventListener('click', async () => {
    try {
      await api('system.set', { hostname: $('sys-hostname').value.trim(), timezone: $('sys-timezone').value.trim(), zonename: $('sys-zonename').value.trim(), ntp: $('sys-ntp').value.trim() })
      msg('系统设置已保存'); loadSys()
    } catch (e) { msg('保存失败：' + e.message, true) }
  })

  $('diag-run').addEventListener('click', async () => {
    const host = $('diag-host').value.trim()
    if (!host) { msg('请输入目标地址', true); return }
    $('diag-out').textContent = '正在 Ping…'
    try {
      const d = await api('diag.ping', { host, count: $('diag-count').value })
      $('diag-out').textContent = d.output || ''
    } catch (e) { $('diag-out').textContent = 'Ping 失败：' + e.message }
  })

  /* 切换到高级设置标签时懒加载一次 */
  let loaded = false
  function loadAll() {
    if (loaded) return
    loaded = true
    loadFw(); loadDhcp(); loadNet(); loadPkg(); loadSvc(); loadSys()
  }
  document.querySelectorAll('[data-tab="advanced"]').forEach((btn) => btn.addEventListener('click', () => setTimeout(loadAll, 60)))
})()

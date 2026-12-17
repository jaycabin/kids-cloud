// 答题上网 · 单题流程
//
// 安全约束：
//   * 答案只在路由器本地判定，GET 响应与前端都不含答案；
//   * 只用 textContent 渲染服务端文本（不 innerHTML）；
//   * 前端只做“是否选过”的 UX 校验，真正判定在 CGI。
(() => {
  'use strict'

  const $ = (id) => document.getElementById(id)
  const els = {
    start: $('screen-start'),
    loading: $('screen-loading'),
    error: $('screen-error'),
    quiz: $('screen-quiz'),
    result: $('screen-result'),
    errorText: $('error-text'),
    reload: $('btn-reload'),
    startBtn: $('btn-start'),
    startTotal: $('start-total'),
    startMinutes: $('start-minutes'),
    qText: $('q-text'),
    qOptions: $('q-options'),
    progress: $('progress-text'),
    barFill: $('bar-fill'),
    back: $('btn-back'),
    next: $('btn-next'),
    resultIcon: $('result-icon'),
    resultTitle: $('result-title'),
    resultDetail: $('result-detail'),
    countdown: $('countdown'),
    again: $('btn-again')
  }

  const CODE_TEXT = {
    portal_disabled: '答题功能未启用，请联系管理员在路由器上打开答题页。',
    bank_unavailable: '题库不可用（文件缺失或无法读取），请联系管理员。',
    bank_invalid: '题库格式有误，请联系管理员检查。',
    bank_too_small: '题库题目不足，请联系管理员补充。',
    bank_not_customized: '答题题库尚未替换为自建题库，请联系管理员按部署文档导入题库。',
    crypto_unavailable: '路由器答题服务配置不完整，请联系管理员。',
    config_invalid: '答题服务配置有误，请联系管理员。',
    rate_limited: '尝试次数过多，请稍后再试。',
    global_rate_limited: '当前答题请求过多，请稍后再试。',
    locked_out: '连续答错次数过多，答题已暂时锁定，请稍后再试。',
    nonce_unavailable: '答题服务暂时不可用，请联系管理员检查路由器存储。',
    random_unavailable: '答题服务无法生成随机题目，请联系管理员。',
    token_expired: '本次答题已超时，已为你重新出题。',
    token_reused: '本次答题已提交过，已为你重新出题。',
    invalid_token: '会话校验失败，已为你重新出题。',
    invalid_request: '提交的数据格式有误，请重试。',
    body_too_large: '提交的数据过大。',
    invalid_content_type: '提交格式不受支持。',
    invalid_method: '请求方式不受支持。',
    unlock_denied: '当前不允许通过答题放行（家长可能已断网），请联系家长。',
    lock_unavailable: '答题服务繁忙，请稍后重试。',
    unlock_failed: '放行失败，请稍后再试或联系管理员。'
  }

  const textFor = (code) => CODE_TEXT[code] || '操作失败（' + String(code || 'unknown') + '），请稍后重试。'

  let token = ''
  let questions = []
  let answers = []
  let index = 0
  let required = 0
  let unlockMinutes = 0
  let countdownTimer = null
  let paperMode = false
  let paperId = ''
  let paperToken = ''
  let paperTotal = 100
  let paperPass = 60

  const screens = [els.start, els.loading, els.error, els.quiz, els.result]
  function showOnly(target) {
    for (const el of screens) el.classList.toggle('hidden', el !== target)
  }

  function showError(code) {
    els.errorText.textContent = textFor(code)
    showOnly(els.error)
  }

  async function readJson(response) {
    try {
      return await response.json()
    } catch {
      return null
    }
  }

  // v1.8：优先 100 分卷（云端组卷/路由器本地判分）；无卷/离线缓存空时回退本地题库。
  async function startFlow() {
    clearTimer()
    paperMode = false
    try {
      const response = await fetch('cgi-bin/exam?op=config', {
        method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' }
      })
      const cfg = await readJson(response)
      if (cfg && cfg.code === 'already_unlocked') {
        showAlreadyUnlocked(cfg)
        return
      }
      if (cfg && cfg.ok && cfg.exam_mode === 'paper') {
        await loadPaper()
        return
      }
    } catch {
      /* 网络/接口不可用 → legacy bank fallback */
    }
    loadQuestions()
  }

  async function loadPaper() {
    clearTimer()
    showOnly(els.loading)
    try {
      const response = await fetch('cgi-bin/exam?op=paper', {
        method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' }
      })
      const data = await readJson(response)
      if (data && (data.code === 'bank_fallback' || data.mode === 'bank')) {
        paperMode = false
        loadQuestions()
        return
      }
      if (!data || !data.ok || !data.paper_token || !Array.isArray(data.questions)) {
        showError(data && data.code)
        return
      }
      paperMode = true
      paperId = String(data.paper_id || '')
      paperToken = String(data.paper_token || '')
      questions = data.questions
      paperTotal = Number(data.total_score) || 100
      paperPass = Number(data.pass_score) || 60
      unlockMinutes = Number(data.unlock_minutes) || 30
      answers = new Array(questions.length).fill('')
      index = 0
      els.startTotal.textContent = String(questions.length)
      els.startMinutes.textContent = String(unlockMinutes)
      renderQuestion()
      showOnly(els.quiz)
    } catch {
      showError('network_error')
    }
  }

  async function submitPaper() {
    if (answers.some((a) => !a)) return
    els.next.disabled = true
    els.next.textContent = '提交中…'
    try {
      const response = await fetch('cgi-bin/exam?op=submit', {
        method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ paper_id: paperId, paper_token: paperToken, answers })
      })
      const data = await readJson(response)
      if (!data) {
        showError('invalid_request')
        return
      }
      if (data.code === 'already_unlocked') {
        showAlreadyUnlocked(data)
        return
      }
      if (data.ok && data.passed) {
        showOnly(els.result)
        els.resultIcon.textContent = '✓'
        els.resultIcon.classList.remove('bad')
        els.resultTitle.textContent = '通过，已为你放行'
        els.resultTitle.className = 'result-title ok'
        els.resultDetail.textContent = '得分 ' + data.score + ' / ' + paperTotal + '（≥' + paperPass + ' 通过）'
        els.again.classList.add('hidden')
        showCountdown(data.expires_at)
        return
      }
      if (data.code === 'not_passed') {
        showOnly(els.result)
        els.resultIcon.textContent = '!'
        els.resultIcon.classList.add('bad')
        els.resultTitle.textContent = '还差一点'
        els.resultTitle.className = 'result-title bad'
        els.resultDetail.textContent = '得分 ' + data.score + ' / ' + paperTotal + '，需 ≥' + paperPass + ' 分。' +
          (data.cooldown_seconds ? ' 冷却 ' + Math.ceil(data.cooldown_seconds / 60) + ' 分钟后可重考。' : '')
        els.countdown.classList.add('hidden')
        els.again.classList.remove('hidden')
        els.again.textContent = '重新出题'
        return
      }
      if (data.code === 'cooldown' || data.code === 'daily_limit' || data.code === 'rate_limited') {
        showError(data.code)
        return
      }
      if (data.code === 'replay' || data.code === 'expired') {
        loadPaper()
        return
      }
      els.next.disabled = false
      els.next.textContent = '提交答案'
      showError(data.code)
    } catch {
      els.next.disabled = false
      els.next.textContent = '提交答案'
      showError('network_error')
    }
  }
  async function loadQuestions() {
    clearTimer()
    showOnly(els.loading)
    try {
      const response = await fetch('cgi-bin/quiz', {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      })
      const data = await readJson(response)
      if (data && data.code === 'already_unlocked') {
        showAlreadyUnlocked(data)
        return
      }
      if (!data || !data.ok) {
        showError(data && data.code)
        return
      }
      token = typeof data.token === 'string' ? data.token : ''
      questions = Array.isArray(data.questions) ? data.questions : []
      required = Number(data.required) || questions.length
      unlockMinutes = Number(data.unlock_minutes) || 0
      if (!token || questions.length === 0) {
        showError('bank_invalid')
        return
      }
      answers = new Array(questions.length).fill('')
      index = 0
      els.startTotal.textContent = String(questions.length)
      els.startMinutes.textContent = String(unlockMinutes || 30)
      renderQuestion()
      showOnly(els.quiz)
    } catch {
      showError('network_error')
    }
  }

  function renderQuestion() {
    const q = questions[index]
    if (!q) return
    els.qText.textContent = String(q.text || '')
    els.qOptions.textContent = ''

    const options = Array.isArray(q.options) ? q.options : []
    options.forEach((optionText, optionIndex) => {
      const letter = String.fromCharCode(65 + optionIndex)
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'option'
      button.setAttribute('role', 'radio')
      button.setAttribute('aria-checked', answers[index] === letter ? 'true' : 'false')
      if (answers[index] === letter) button.classList.add('selected')

      const tag = document.createElement('span')
      tag.className = 'letter'
      tag.textContent = letter
      const text = document.createElement('span')
      text.textContent = String(optionText || '')

      button.appendChild(tag)
      button.appendChild(text)
      button.addEventListener('click', () => choose(letter))
      els.qOptions.appendChild(button)
    })

    els.progress.textContent = index + 1 + ' / ' + questions.length
    els.barFill.style.width = Math.round(((index + 1) / questions.length) * 100) + '%'
    els.back.disabled = index === 0
    els.next.disabled = !answers[index]
    els.next.textContent = index === questions.length - 1 ? '提交答案' : '下一题'
  }

  function choose(letter) {
    answers[index] = letter
    renderQuestion()
  }

  function goNext() {
    if (!answers[index]) return
    if (index < questions.length - 1) {
      index += 1
      renderQuestion()
      return
    }
    submit()
  }

  function goBack() {
    if (index > 0) {
      index -= 1
      renderQuestion()
    }
  }

  async function submit() {
    if (paperMode) return submitPaper()
    if (answers.some((a) => !a)) return
    els.next.disabled = true
    els.next.textContent = '提交中…'
    const answerText = questions.map((q, i) => String(q.id) + ':' + answers[i]).join(',')
    try {
      const response = await fetch('cgi-bin/quiz', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ token, answers: answerText })
      })
      const data = await readJson(response)
      if (response.status === 429) {
        showError('rate_limited')
        return
      }
      if (!data) {
        showError('invalid_request')
        return
      }
      if (data.code === 'already_unlocked') {
        showAlreadyUnlocked(data)
        return
      }
      if (data.ok && data.correct !== undefined) {
        showSuccess(data)
        return
      }
      if (data.code === 'not_passed') {
        showNotPassed(data)
        return
      }
      if (['token_expired', 'token_reused', 'invalid_token'].includes(data.code)) {
        loadQuestions()
        return
      }
      els.next.disabled = false
      els.next.textContent = '提交答案'
      els.resultDetail.textContent = textFor(data.code)
      showError(data.code)
    } catch {
      els.next.disabled = false
      els.next.textContent = '提交答案'
      showError('network_error')
    }
  }

  function clearTimer() {
    if (countdownTimer) {
      clearInterval(countdownTimer)
      countdownTimer = null
    }
  }

  function showCountdown(expiresAt) {
    clearTimer()
    const end = Number(expiresAt) > 0
      ? Number(expiresAt) * 1000
      : Date.now() + Number(unlockMinutes || 0) * 60000
    const tick = () => {
      const left = Math.max(0, Math.round((end - Date.now()) / 1000))
      const minutes = Math.floor(left / 60)
      const seconds = left % 60
      els.countdown.textContent = '已放行，剩余 ' + minutes + ' 分 ' + String(seconds).padStart(2, '0') + ' 秒'
      els.countdown.classList.remove('hidden')
      if (left <= 0) {
        clearTimer()
        els.countdown.textContent = '上网时间已用完，如需继续请再答一轮。'
        els.again.classList.remove('hidden')
      }
    }
    tick()
    countdownTimer = setInterval(tick, 1000)
  }

  function showSuccess(data) {
    showOnly(els.result)
    els.resultIcon.textContent = '✓'
    els.resultIcon.classList.remove('bad')
    els.resultTitle.textContent = '通过，已为你放行'
    els.resultTitle.className = 'result-title ok'
    var rewardText = ''
    if (data.reward_seconds !== undefined && data.reward_seconds !== null && Number(data.reward_seconds) >= 0) {
      var rs = Number(data.reward_seconds)
      if (rs > 0) rewardText = '；本次奖励 ' + (rs >= 60 ? (Math.round(rs / 6) / 10) + ' 分钟' : rs + ' 秒')
      if (data.capped) rewardText += '（本轮奖励已达上限）'
    } else if (data.reward_kind === 'halve' && data.capped) {
      rewardText = '；本轮奖励已达上限'
    }
    els.resultDetail.textContent =
      '答对 ' + data.correct + ' / ' + data.total + ' 题（要求 ' + data.required + ' 题）' + rewardText
    els.again.classList.add('hidden')
    showCountdown(data.expires_at)
  }

  // 已放行（block 策略）：显示放行剩余时间，到期自动回到答题
  function showAlreadyUnlocked(data) {
    clearTimer()
    showOnly(els.result)
    els.resultIcon.textContent = '✓'
    els.resultIcon.classList.remove('bad')
    els.resultTitle.textContent = '正在放行中'
    els.resultTitle.className = 'result-title ok'
    els.again.classList.add('hidden')
    var exp = Number(data.expires_at) || 0
    if (exp > 0) {
      els.resultDetail.textContent = '放行结束后可以再来答题，届时可重新获得完整时长。'
      var end = exp * 1000
      var tick = function () {
        var left = Math.max(0, Math.round((end - Date.now()) / 1000))
        var m = Math.floor(left / 60)
        var s = left % 60
        els.countdown.textContent = '放行剩余 ' + m + ' 分 ' + String(s).padStart(2, '0') + ' 秒'
        els.countdown.classList.remove('hidden')
        if (left <= 0) {
          clearTimer()
          startFlow()
        }
      }
      tick()
      countdownTimer = setInterval(tick, 1000)
    } else {
      els.resultDetail.textContent = '家长已临时放行，无需答题。'
      els.countdown.classList.add('hidden')
    }
  }

  function showNotPassed(data) {
    showOnly(els.result)
    els.resultIcon.textContent = '!'
    els.resultIcon.classList.add('bad')
    els.resultTitle.textContent = '还差一点'
    els.resultTitle.className = 'result-title bad'
    els.resultDetail.textContent =
      '答对 ' + data.correct + ' / ' + data.total + ' 题，需要答对 ' + data.required + ' 题。'
    els.countdown.classList.add('hidden')
    els.again.classList.remove('hidden')
    els.again.textContent = '重新出题'
  }

  els.startBtn.addEventListener('click', startFlow)
  els.reload.addEventListener('click', startFlow)
  els.next.addEventListener('click', goNext)
  els.back.addEventListener('click', goBack)
  els.again.addEventListener('click', startFlow)

  showOnly(els.start)
})()

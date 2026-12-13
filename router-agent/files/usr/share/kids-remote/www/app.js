// 答题上网 · 本地答题页逻辑
//
// 安全约束：
//   * 答案只在路由器本地判定——本文件与 GET 响应中都不含任何答案字段；
//   * 只用 textContent 渲染服务端文本（不 innerHTML，防题库内容 XSS）；
//   * 提交的答案由 CGI 严格校验，前端校验只是 UX（未答题提示）。
(() => {
  'use strict'

  const $ = (id) => document.getElementById(id)
  const els = {
    loading: $('state-loading'),
    error: $('state-error'),
    errorText: $('error-text'),
    refresh: $('btn-refresh'),
    form: $('quiz-form'),
    questions: $('questions'),
    progress: $('meta-progress'),
    required: $('meta-required'),
    submit: $('btn-submit'),
    submitHint: $('submit-hint'),
    result: $('state-result'),
    resultTitle: $('result-title'),
    resultDetail: $('result-detail'),
    countdown: $('countdown'),
    retry: $('btn-retry')
  }

  let token = ''
  let requiredCount = 0
  let questionList = []
  let countdownTimer = null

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

  function textFor(code) {
    return CODE_TEXT[code] || '操作失败（' + String(code || 'unknown') + '），请稍后重试。'
  }

  function show(el) {
    el.classList.remove('hidden')
  }
  function hide(el) {
    el.classList.add('hidden')
  }
  function showOnly(target) {
    for (const key of ['loading', 'error', 'form', 'result']) {
      if (els[key] === target) show(els[key])
      else hide(els[key])
    }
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

  async function loadQuestions() {
    if (countdownTimer) clearInterval(countdownTimer)
    showOnly(els.loading)
    els.loading.querySelector('p').textContent = '正在加载题目…'
    try {
      const response = await fetch('cgi-bin/quiz', {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      })
      const data = await readJson(response)
      if (!data || !data.ok) {
        showError(data && data.code)
        return
      }
      renderQuestions(data)
    } catch {
      showError('network_error')
    }
  }

  function renderQuestions(data) {
    token = typeof data.token === 'string' ? data.token : ''
    requiredCount = Number(data.required) || 0
    questionList = Array.isArray(data.questions) ? data.questions : []
    if (!token || questionList.length === 0) {
      showError('bank_invalid')
      return
    }

    els.questions.textContent = ''
    questionList.forEach((question, index) => {
      const li = document.createElement('li')
      li.className = 'question'

      const title = document.createElement('p')
      title.className = 'q-text'
      title.textContent = index + 1 + '. ' + String(question.text || '')
      li.appendChild(title)

      const options = document.createElement('div')
      options.className = 'options'
      const list = Array.isArray(question.options) ? question.options : []
      list.forEach((optionText, optionIndex) => {
        const letter = String.fromCharCode(65 + optionIndex)
        const label = document.createElement('label')
        label.className = 'option'
        const input = document.createElement('input')
        input.type = 'radio'
        input.name = 'q-' + String(question.id || index)
        input.value = letter
        const span = document.createElement('span')
        span.textContent = letter + '. ' + String(optionText || '')
        label.appendChild(input)
        label.appendChild(span)
        options.appendChild(label)
      })
      li.appendChild(options)
      els.questions.appendChild(li)
    })

    els.progress.textContent = '共 ' + questionList.length + ' 题'
    els.required.textContent = '答对 ' + requiredCount + ' 题即可通过'
    if (data.unlock_minutes) {
      els.submitHint.textContent =
        '通过后放行 ' + data.unlock_minutes + ' 分钟。答案由路由器本地判定，不会发到互联网。'
    }
    els.submit.disabled = false
    els.submit.textContent = '提交答案'
    showOnly(els.form)
  }

  function collectAnswers() {
    let allAnswered = true
    const parts = []
    questionList.forEach((question) => {
      const selected = document.querySelector(
        'input[name="q-' + CSS.escape(String(question.id)) + '"]:checked'
      )
      if (!selected) {
        allAnswered = false
        return
      }
      parts.push(String(question.id) + ':' + selected.value)
    })
    return { allAnswered, answers: parts.join(',') }
  }

  function showCountdown(expiresAt, unlockMinutes) {
    if (countdownTimer) clearInterval(countdownTimer)
    const end = Number(expiresAt) > 0 ? Number(expiresAt) * 1000 : Date.now() + Number(unlockMinutes || 0) * 60000
    const tick = () => {
      const left = Math.max(0, Math.round((end - Date.now()) / 1000))
      const minutes = Math.floor(left / 60)
      const seconds = left % 60
      els.countdown.textContent =
        '已放行，剩余 ' + minutes + ' 分 ' + String(seconds).padStart(2, '0') + ' 秒'
      els.countdown.classList.remove('hidden')
      if (left <= 0) {
        clearInterval(countdownTimer)
        countdownTimer = null
        els.countdown.textContent = '上网时间已用完，如需继续请再答一轮。'
        show(els.retry)
      }
    }
    tick()
    countdownTimer = setInterval(tick, 1000)
  }

  function showSuccess(data) {
    showOnly(els.result)
    els.resultTitle.textContent = '通过！已为你放行上网'
    els.resultTitle.className = 'result-title ok'
    els.resultDetail.textContent =
      '答对 ' + data.correct + ' / ' + data.total + ' 题（要求 ' + data.required + ' 题）'
    showCountdown(data.expires_at, data.unlock_minutes)
    hide(els.retry)
  }

  function showNotPassed(data) {
    showOnly(els.result)
    els.resultTitle.textContent = '未通过，再看看题目吧'
    els.resultTitle.className = 'result-title bad'
    els.resultDetail.textContent =
      '答对 ' + data.correct + ' / ' + data.total + ' 题，需要答对 ' + data.required + ' 题。'
    hide(els.countdown)
    show(els.retry)
    els.retry.textContent = '重新出题'
  }

  async function submitAnswers(event) {
    event.preventDefault()
    if (countdownTimer) return
    const { allAnswered, answers } = collectAnswers()
    if (!allAnswered) {
      els.submitHint.textContent = '还有题目没有选择答案，请全部作答后再提交。'
      return
    }
    els.submit.disabled = true
    els.submit.textContent = '提交中…'
    try {
      const response = await fetch('cgi-bin/quiz', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ token, answers })
      })
      const data = await readJson(response)
      if (response.status === 429) {
        els.submitHint.textContent = textFor('rate_limited')
        els.submit.disabled = false
        els.submit.textContent = '提交答案'
        return
      }
      if (!data) {
        els.submitHint.textContent = textFor('invalid_request')
        els.submit.disabled = false
        els.submit.textContent = '提交答案'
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
      if (data.code === 'token_expired' || data.code === 'token_reused' || data.code === 'invalid_token') {
        loadQuestions()
        return
      }
      els.submit.disabled = false
      els.submit.textContent = '提交答案'
      els.submitHint.textContent = textFor(data.code)
    } catch {
      els.submit.disabled = false
      els.submit.textContent = '提交答案'
      els.submitHint.textContent = textFor('network_error')
    }
  }

  els.form.addEventListener('submit', submitAnswers)
  els.refresh.addEventListener('click', loadQuestions)
  els.retry.addEventListener('click', loadQuestions)

  loadQuestions()
})()

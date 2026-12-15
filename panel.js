const $ = id => document.getElementById(id)
const number = new Intl.NumberFormat('zh-CN')
const preset = {
  exposureThreshold: { slider: 'exposure-slider', values: [4.8, 7.2, 9.6] },
  capacityTriggerPercent: { slider: 'capacity-slider', values: [20, 30, 50] },
}
const fields = [...Object.keys(preset), 'pressurePercent', 'windowTokens', 'reviewMode', 'reviewEffort', 'inputRate', 'cachedInputRate', 'outputRate', 'workspaceRoot']
const labels = {
  triggered: '触发审查', completed: '审查完成', applied: '已卸载', skipped: '保留上下文',
  failure: '审查失败', pressure_wait: '达到压力线并等待', native_compaction: 'Codex 原生压缩',
  repair: '修正审查输出',
}
const reasons = { capacity: '容量水位', interaction_exposure: '交互累计', native_pressure: '上下文压力' }
const times = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const recentTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
let selected = new URL(location.href).searchParams.get('session') ?? ''
let range = 50
let plot
let activitySignature
let activityCutoff
let revision = 0
let busy = false
let conversations = new Map()
let optionSignature = ''
let searchTerm = ''
let searchTimer

function sessionLabel(entry) {
  const kind = { test: '内部测试', pilot: '早期试验', unmatched: '等待匹配' }[entry.kind]
  const date = entry.updated ? recentTime.format(entry.updated) : ''
  return [entry.title, entry.project ?? kind, date].filter(Boolean).join(' · ')
}

function showConversation() {
  const entry = conversations.get(selected)
  const open = $('open-chat')
  open.hidden = !entry?.chatId
  if (entry?.chatId) open.href = 'codex://threads/' + entry.chatId
  else open.removeAttribute('href')
  $('policy-scope').textContent = entry ? '保存到「' + entry.title + '」'
    : selected ? '保存到当前选择的会话' : '尚未单独设置的会话会继承这些值'
  $('session-details').textContent = !selected ? '新会话的默认触发设置'
    : !entry ? '正在查找这个 Codex 会话'
      : entry.kind === 'test' ? '内部验证记录'
        : entry.kind === 'pilot' ? '早期试验 · 此面板只统计完整版'
          : [entry.project || '', entry.usingCurator ? (!entry.tracked ? '尚无 T 请求记录' : '已接入 T')
            : entry.tracked ? '有 T 历史记录' : '未接入 T'].filter(Boolean).join(' · ')
}

async function api(path, params = {}, options = {}) {
  const query = new URLSearchParams(params)
  const response = await fetch('/curator/' + path + '?' + query, options)
  const value = await response.json()
  if (!response.ok) throw new Error(value.error)
  return value
}

async function readStatus(session, limit) {
  let data = await api('status', { session, limit })
  if (data.activityWindow === limit || data.samples.length < limit || !data.activity.length) return data

  // The running gateway may still serve the old status format until it next starts.
  const first = data.samples[0].at
  if (data.activity.every(entry => entry.at > first)) return data
  if (activityCutoff?.session !== session || activityCutoff.limit !== limit || activityCutoff.first !== first) {
    const lookback = { 20: 50, 50: 100, 100: 'all' }[limit]
    data = await api('status', { session, limit: lookback })
    activityCutoff = { session, limit, first: data.samples.at(-limit)?.at,
      after: data.samples.at(-limit - 1)?.at }
  }
  const after = activityCutoff.after
  if (after !== undefined) data.activity = data.activity.filter(entry => entry.at >= after)
  return data
}

const memory = $('writeLongTermMemory')
let savingMemory = false
function showPolicy(policy) {
  if (!savingMemory) {
    memory.checked = policy.writeLongTermMemory !== false
    memory.disabled = typeof policy.writeLongTermMemory !== 'boolean'
  }
  for (const key of fields) if (document.activeElement !== $(key)) $(key).value = policy[key]
  $('workspaceRoot').disabled = !selected || policy.reviewMode === 'snapshot'
  $('workspaceRoot').placeholder = policy.reviewMode === 'snapshot' ? '独立快照仅查阅会话历史' : '选择会话后可设置项目目录'
  for (const [key, spec] of Object.entries(preset)) {
    const index = spec.values.indexOf(policy[key])
    if (index !== -1 && document.activeElement !== $(spec.slider)) $(spec.slider).value = index
    for (const button of document.querySelectorAll('[data-key="' + key + '"] button')) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.value) === policy[key]))
    }
  }
}

async function save(key, value) {
  const session = selected
  const editing = ++revision
  $('save-status').textContent = '正在保存'
  try {
    const policy = await api('settings', { session }, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [key]: value }),
    })
    if (editing === revision) {
      if (session === selected) showPolicy(policy)
      $('save-status').textContent = '已自动保存'
    }
  } catch (error) {
    if (editing === revision) $('save-status').textContent = error.message
    if (key === memory.id && session === selected) memory.checked = !value
  }
}

memory.addEventListener('change', async () => {
  const session = selected
  savingMemory = true
  memory.disabled = true
  try { await save(memory.id, memory.checked) }
  finally {
    savingMemory = false
    memory.disabled = session !== selected
    refresh()
  }
})

for (const key of fields) $(key).addEventListener('change', event => {
  const field = event.target
  if (!field.checkValidity() || (field.value === '' && key !== 'workspaceRoot')) {
    $('save-status').textContent = '请输入有效的设置值'
    return
  }
  save(key, field.type === 'number' ? Number(field.value) : field.value)
})
for (const [key, spec] of Object.entries(preset)) {
  $(spec.slider).addEventListener('change', event => save(key, spec.values[Number(event.target.value)]))
  for (const button of document.querySelectorAll('[data-key="' + key + '"] button')) {
    button.addEventListener('click', () => save(key, Number(button.dataset.value)))
  }
}

function chart({ samples, capacity, windowSize }) {
  const canvas = $('chart')
  const { width, height } = canvas.getBoundingClientRect()
  const dpr = window.devicePixelRatio || 1
  canvas.width = Math.floor(width * dpr)
  canvas.height = Math.floor(height * dpr)
  const context = canvas.getContext('2d')
  context.scale(dpr, dpr)
  const style = getComputedStyle(document.documentElement)
  const left = 35, right = width - 10, top = 12, floor = height - 19
  const max = Math.ceil(Math.max(1, ...samples.map(point => point.occupancy)))
  const y = occupancy => floor - (floor - top) * occupancy / max
  context.font = '11px Segoe UI, sans-serif'
  for (const tick of [0, max / 4, max / 2, max * 3 / 4, max]) {
    context.strokeStyle = style.getPropertyValue('--line')
    context.beginPath()
    context.moveTo(left, y(tick))
    context.lineTo(right, y(tick))
    context.stroke()
    context.fillStyle = style.getPropertyValue('--muted')
    context.fillText(Math.round(tick * 100) + '%', 0, y(tick) + 4)
  }
  context.setLineDash([4, 3])
  context.strokeStyle = style.getPropertyValue('--threshold')
  context.beginPath()
  context.moveTo(left, y(capacity / 100))
  context.lineTo(right, y(capacity / 100))
  context.stroke()
  context.setLineDash([])
  if (!samples.length) {
    context.fillText('当前会话还没有模型请求记录', left + 12, y(.5) - 6)
    return
  }
  const step = (right - left) / (windowSize - 1)
  const points = samples.map((sample, index) =>
    [right - step * (samples.length - 1 - index), y(sample.occupancy)])
  context.strokeStyle = style.getPropertyValue('--accent')
  context.lineWidth = 2
  context.beginPath()
  for (const [index, [x, px]] of points.entries()) index ? context.lineTo(x, px) : context.moveTo(x, px)
  context.stroke()
  context.fillStyle = context.strokeStyle
  for (const [index, [x, px]] of points.entries()) {
    context.beginPath()
    context.arc(x, px, samples[index].compact ? 4 : 2.5, 0, Math.PI * 2)
    context.fill()
  }
}

function render(data) {
  showPolicy(data.policy)
  const samples = data.samples.slice(-range).map(sample => sample.actualTokens > 0 && sample.window > 0
    ? { ...sample, occupancy: sample.actualTokens / sample.window } : sample)
  plot = { samples, capacity: data.policy.capacityTriggerPercent, windowSize: range }
  chart(plot)
  const windowLabel = '最近 ' + range + ' 次请求'
  $('samples').textContent = windowLabel + ' · ' + plot.samples.length + ' 个样本'
  $('activity-window').textContent = windowLabel + ' · ' + (data.activity.length
    ? number.format(data.activity.length) + ' 条日志' : '暂无审查日志')
  for (const button of $('range').children) button.setAttribute('aria-pressed', String(Number(button.dataset.limit) === range))
  $('exposure').textContent = '累计暴露 ' + (data.schedule?.exposure ?? 0).toFixed(2)
  $('current-job').textContent = data.job ? '后台审查 · ' + ({
    analysis: '分析当前目标', offload: '卸载判断', unified: '合并审查', queued: '等待处理',
    snapshot: '独立快照', snapshot_repair: '修正审查结果', group_repair: '核对步骤分组',
  }[data.job.stage] ?? data.job.stage) + (data.job.waiting ? ' · 有待审请求' : '') : ''
  $('usage').textContent = 'T 用量 ' + number.format(data.usage.input) + ' 输入 · ' + number.format(data.usage.output) + ' 输出'
  $('cost').textContent = '累计估算 ' + (data.estimatedCost === null ? '未设单价' : '¥' + data.estimatedCost.toFixed(4))
  $('archived').textContent = '已归档 ' + data.archived + ' 项'
  const signature = JSON.stringify([selected, data.activity])
  if (signature === activitySignature) return
  activitySignature = signature
  const events = $('events')
  const scrollTop = events.dataset.session === selected ? events.scrollTop : 0
  events.replaceChildren(...data.activity.map(entry => {
    const row = document.createElement('li')
    const at = document.createElement('time')
    at.textContent = times.format(entry.at)
    const label = document.createElement('span')
    const trigger = entry.reasons?.map(reason => reasons[reason]).filter(Boolean).join('、')
    const details = trigger || (entry.removed ? '移出 ' + entry.removed + ' 个条目'
      : entry.ms !== undefined ? (entry.ms / 1000).toFixed(2) + ' 秒'
        : entry.reason === 'goal_changed' ? '目标已切换' : entry.issue ?? '')
    label.textContent = labels[entry.kind] + (details ? ' · ' + details : '')
    row.append(at, label)
    return row
  }))
  events.dataset.session = selected
  events.scrollTop = scrollTop
}

async function refresh() {
  if (busy) return
  busy = true
  const before = revision
  try {
    const sessions = await api('sessions', { session: selected, q: searchTerm })
    const chooser = $('session')
    conversations = new Map(sessions.map(entry => [entry.id, entry]))
    if (document.activeElement !== chooser) {
      const visible = searchTerm ? sessions.filter(entry => entry.id === selected
        || [entry.title, entry.project].some(value => value?.toLowerCase().includes(searchTerm.toLowerCase()))) : sessions
      const groups = [
        ['已接入 T', visible.filter(entry => entry.kind === 'chat' && (entry.usingCurator || entry.tracked))],
        ['其他本地聊天', visible.filter(entry => entry.kind === 'chat' && !entry.usingCurator && !entry.tracked)],
        ['内部验证', visible.filter(entry => ['test', 'pilot'].includes(entry.kind))],
        ['暂未匹配', visible.filter(entry => entry.kind === 'unmatched')],
      ]
      const signature = JSON.stringify(groups.map(([label, entries]) => [label, entries.map(entry => [entry.id, sessionLabel(entry)])]))
      if (signature !== optionSignature || !chooser.options.length) {
        const options = [new Option('默认设置', '')]
        for (const [label, entries] of groups) {
          if (!entries.length) continue
          const group = document.createElement('optgroup')
          group.label = label
          group.append(...entries.map(entry => new Option(sessionLabel(entry), entry.id)))
          options.push(group)
        }
        chooser.replaceChildren(...options)
        optionSignature = signature
      }
      chooser.value = selected
    }
    showConversation()
    const session = selected
    const data = await readStatus(session, range)
    if (before === revision && session === selected) render(data)
  } catch (error) {
    $('save-status').textContent = error.message
  } finally {
    busy = false
  }
}

$('session').addEventListener('change', event => {
  selected = event.target.value
  memory.disabled = true
  const url = new URL(location.href)
  if (selected) url.searchParams.set('session', selected)
  else url.searchParams.delete('session')
  history.replaceState(null, '', url)
  showConversation()
  revision++
  $('matches').replaceChildren()
  refresh()
})
$('session-search').addEventListener('input', event => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchTerm = event.target.value.trim()
    refresh()
  }, 250)
})
$('range').addEventListener('click', event => {
  if (!event.target.dataset.limit) return
  range = Number(event.target.dataset.limit)
  revision++
  refresh()
})
$('search').addEventListener('submit', async event => {
  event.preventDefault()
  if (!selected) {
    $('matches').textContent = '请先选择会话'
    return
  }
  try {
    const query = $('query').value.trim()
    const params = /^(experience|source):/.test(query) ? { ref: query } : { q: query }
    const matches = await api('history', { session: selected, ...params })
    $('matches').replaceChildren(...matches.map(match => {
      const article = document.createElement('article')
      const summary = document.createElement('strong')
      summary.textContent = match.object ?? match.source
      article.append(summary)
      for (const item of match.originals ?? [match]) {
        const original = document.createElement('pre')
        original.textContent = item.original
        article.append(original)
      }
      return article
    }))
    if (!matches.length) $('matches').textContent = '没有匹配的记录'
  } catch (error) {
    $('matches').textContent = error.message
  }
})
new ResizeObserver(() => { if (plot) chart(plot) }).observe($('chart'))
refresh()
setInterval(refresh, 1800)

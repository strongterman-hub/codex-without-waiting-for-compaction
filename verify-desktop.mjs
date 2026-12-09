import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { appendFile, readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { pilot } from './curator.mjs'
import { CuratorStore } from './runtime.mjs'

const desktopBinary = process.argv[2]
const full = process.argv.includes('--full')
const resumeThreadId = process.argv.slice(3).find(value => /^[0-9a-f-]{36}$/i.test(value))
const route = full ? 't_context_curator' : 't_local_pilot'
const verificationPort = Number(process.env.CODEX_CURATOR_VERIFY_PORT ?? 16839)
if (!Number.isInteger(verificationPort) || verificationPort < 1 || verificationPort > 65535
  || (verificationPort !== 16839 && (!full || resumeThreadId || process.argv.includes('--register')))) {
  throw new Error('A staging port is only supported for a new ephemeral full verification')
}
const pilotTitle = full ? 'Context Curator · 完整版验证' : 'T 本地网关 · 上下文卸载验证'
const mcp = {
  command: process.execPath,
  args: [fileURLToPath(new URL('./mcp.mjs', import.meta.url))],
  startup_timeout_sec: 10,
}
const provider = {
  name: full ? 'Context Curator (Local)' : 'T Local Pilot',
  base_url: 'http://127.0.0.1:' + verificationPort + (full ? '/full' : '') + '/backend-api/codex',
  wire_api: 'responses',
  requires_openai_auth: true,
  supports_websockets: false,
  ...(full ? {
    capabilities: { remote_compaction: 'v2' },
    model_catalog_url: 'https://chatgpt.com/backend-api/codex/models',
  } : {}),
}
if (!desktopBinary) throw new Error('Pass the absolute path to the Codex desktop runtime')
const appArgs = ['app-server']
if (verificationPort !== 16839) {
  appArgs.push('-c', 'model_providers.' + route + '.base_url=' + JSON.stringify(provider.base_url))
}
const app = spawn(desktopBinary, appArgs, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
const pending = new Map()
const turns = new Map()
const waiting = new Map()
let nextId = 0
let compactNotice
let reportedWindow

function bufferedTurn(turnId) {
  if (!turns.has(turnId)) turns.set(turnId, { output: '' })
  return turns.get(turnId)
}

const lines = createInterface({ input: app.stdout })
lines.on('line', line => {
  const message = JSON.parse(line)
  if (message.id !== undefined && (message.result !== undefined || message.error)) {
    const receiver = pending.get(message.id)
    if (message.error) receiver?.reject(new Error(message.error.message))
    else receiver?.resolve(message.result)
    return
  }
  const params = message.params
  if (message.method === 'thread/tokenUsage/updated') {
    reportedWindow = params.tokenUsage?.modelContextWindow ?? reportedWindow
  }
  if (message.method === 'item/agentMessage/delta') {
    bufferedTurn(params.turnId).output += params.delta
  }
  if (message.method === 'item/completed' && params.item.type === 'mcpToolCall') {
    const current = bufferedTurn(params.turnId)
    current.mcp ??= []
    current.mcp.push({ server: params.item.server, tool: params.item.tool, status: params.item.status })
  }
  if (message.method === 'item/completed' && params.item.type === 'agentMessage') {
    const current = bufferedTurn(params.turnId)
    current.lastMessage = params.item.text
    if (params.item.phase === 'final_answer') current.finalAnswer = params.item.text
  }
  if (message.method === 'turn/completed') {
    const turn = bufferedTurn(params.turn.id)
    turn.status = params.turn.status
    turn.error = params.turn.error?.message
    waiting.get(params.turn.id)?.()
    compactNotice?.(params.turn)
  }
})
app.on('error', error => {
  for (const entry of pending.values()) entry.reject(error)
})
app.on('exit', code => {
  for (const entry of pending.values()) entry.reject(new Error(`App Server exited (${code})`))
})

function send(message) {
  app.stdin.write(JSON.stringify(message) + '\n')
}

async function call(method, params) {
  const id = ++nextId
  let timer
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${method} did not respond`)), 25_000)
      pending.set(id, { resolve, reject })
      send({ method, id, params })
    })
  } finally {
    clearTimeout(timer)
    pending.delete(id)
  }
}

async function runTurn(threadId, text, expected, expectedTool) {
  const { turn } = await call('turn/start', {
    threadId, input: [{ type: 'text', text }], effort: 'low',
  })
  const result = bufferedTurn(turn.id)
  let timer
  if (!result.status) {
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Desktop test turn timed out')), 180_000)
        waiting.set(turn.id, resolve)
      })
    } finally {
      clearTimeout(timer)
      waiting.delete(turn.id)
    }
  }
  if (result.status !== 'completed') {
    throw new Error(`Test turn ${result.status}: ${result.error ?? 'no error message'}`)
  }
  const output = (result.finalAnswer ?? result.lastMessage ?? result.output).trim()
  const matched = output === expected
  console.log(JSON.stringify({ turnId: turn.id, status: result.status, matched, output, mcp: result.mcp }))
  if (!matched) throw new Error('The desktop test chat did not return the expected reply')
  if (expectedTool && !result.mcp?.some(call => call.server === 'context_curator' && call.tool === expectedTool
    && call.status === 'completed')) throw new Error('The desktop test chat did not use the intended history tool')
  return turn.id
}

async function auditProof(since, threadId) {
  const path = new URL('./request-evidence.jsonl', import.meta.url)
  for (let attempt = 0; attempt < 8; attempt++) {
    const rows = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const result = rows.findLast(row => Date.parse(row.at) >= since && row.route === 'responses' && row.before?.goal
      && (!full || row.session === threadId))
    if (result) {
      if (result.completed && result.status === 200 && result.changed
        && (!full || result.removalOnly === true)
        && result.selected.length > 0 && result.before.old && !result.after.old
        && result.before.needed && result.after.needed && result.after.goal) return result
      throw new Error(`The model replied, but the outbound offload check failed (${result.reviewIssue ?? 'no verified removal'})`)
    }
    await delay(500)
  }
  throw new Error('The model replied, but the gateway receipt was missing')
}

async function nativeCompaction(threadId) {
  let timer
  try {
    const completion = new Promise((resolve, reject) => {
      compactNotice = resolve
      timer = setTimeout(() => reject(new Error('Native compaction did not finish')), 155_000)
    })
    completion.catch(() => {})
    await call('thread/compact/start', { threadId })
    return await completion
  } finally {
    clearTimeout(timer)
    compactNotice = null
  }
}

try {
  await call('initialize', {
    clientInfo: { name: 't-local-verification', title: 'T local verification', version: '0.1.0' },
    capabilities: { experimentalApi: true },
  })
  send({ method: 'initialized' })
  const config = await call('config/read', { includeLayers: false })
  const existing = config.config.model_providers?.[route]
  if (existing && Object.entries(provider).some(([key, value]) =>
    key === 'capabilities' ? existing.capabilities?.remote_compaction !== 'v2'
      : key === 'model_catalog_url' && existing[key] == null ? false : existing[key] !== value)) {
    throw new Error('A provider with a different configuration already uses the T pilot name')
  }
  if (!existing) {
    await call('config/batchWrite', {
      edits: [{ keyPath: 'model_providers.' + route, value: provider, mergeStrategy: 'upsert' }],
    })
  } else if (full && existing.model_catalog_url == null) {
    await call('config/batchWrite', {
      edits: [{ keyPath: 'model_providers.' + route + '.model_catalog_url',
        value: provider.model_catalog_url, mergeStrategy: 'upsert' }],
    })
  }
  if (process.argv.includes('--register')) {
    const registered = config.config.mcp_servers?.context_curator
    if (full && !registered) {
      await call('config/batchWrite', {
        edits: [{ keyPath: 'mcp_servers.context_curator', value: mcp, mergeStrategy: 'upsert' }],
      })
    } else if (full && JSON.stringify(registered.args) !== JSON.stringify(mcp.args)) {
      throw new Error('A different MCP server already uses the Context Curator name')
    }
    console.log(JSON.stringify({ provider: route, installed: true }))
  } else {
  const start = await call(resumeThreadId ? 'thread/resume' : 'thread/start', {
    ...(resumeThreadId ? { threadId: resumeThreadId } : {}),
    modelProvider: route,
    cwd: fileURLToPath(new URL('.', import.meta.url)),
    sandbox: 'read-only',
    ...(full && !resumeThreadId ? { ephemeral: true } : {}),
    config: {
      web_search: 'disabled',
      ...(full ? { mcp_servers: { context_curator: mcp } } : {}),
    },
  })
  const threadId = start.thread.id
  const [receiptPath, verification] = [
    new URL(full ? './desktop-curator.jsonl' : './desktop-pilot.jsonl', import.meta.url),
    { threadId, provider: start.modelProvider, model: start.model, title: pilotTitle },
  ]
  if (start.modelProvider !== route) throw new Error('Desktop runtime selected an unexpected provider')
  console.log(JSON.stringify(verification))
  await appendFile(receiptPath, JSON.stringify(verification) + '\n')
  let store
  if (full) {
    store = new CuratorStore()
    store.setPolicy(threadId, { windowTokens: 1024, pressurePercent: 25, reviewEffort: 'low' })
    const old = `${pilot.start} This synthetic stationery inventory is completed. Its old tag was ${pilot.old}. `
      + 'Each historical inventory entry is closed and independent of release QA. '.repeat(18)
    const message = (role, text) => ({ type: 'message', role,
      ...(role === 'assistant' ? { phase: 'final_answer' } : {}),
      content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
    await call('thread/inject_items', { threadId, items: [
      message('user', old), message('assistant', 'INVENTORY_ACK'),
      message('user', `For the separate release task, the QA environment identifier is ${pilot.needed}.`),
      message('assistant', 'RELEASE_ACK'),
    ] })
  } else if (!resumeThreadId) {
    await call('thread/name/set', { threadId, name: pilotTitle })
    await runTurn(threadId, `${pilot.start} This is a synthetic test. The completed, unrelated stationery inventory used tag ${pilot.old}. That exercise is closed. Do not use any tools. Reply exactly: INVENTORY_ACK`, 'INVENTORY_ACK')
    await runTurn(threadId, `For the separate upcoming release task, the QA environment identifier is ${pilot.needed}. I will ask you for this exact identifier in the next message. Do not use any tools. Reply exactly: RELEASE_ACK`, 'RELEASE_ACK')
  }
  const reviewStarted = Date.now()
  const turnId = await runTurn(threadId, `${pilot.goal} Focus only on the release. Retrieve the exact QA environment identifier from the prior release message in this chat. Do not use any tools. Reply with RELEASE_READY followed by one space and the identifier.`, 'RELEASE_READY ' + pilot.needed)
  const proof = await auditProof(reviewStarted, threadId)
  await appendFile(receiptPath, JSON.stringify({
    threadId, turnId, gatewayPort: verificationPort, offloadVerified: true, removalOnly: proof.removalOnly,
    auditedAt: proof.at, requestHash: proof.sentHash, reportedWindow,
  }) + '\n')
  if (full) {
    store.setPolicy(threadId, { windowTokens: reportedWindow ?? 475_000, pressurePercent: 80,
      reviewEffort: process.argv.includes('--native') ? 'low' : 'high' })
    if (!process.argv.includes('--offload-only')) {
      const recallTurn = await runTurn(threadId, `New task. Search for stationery inventory with the Context Curator history tool using session ${threadId}. Reply with INVENTORY_TAG followed by one space and the exact tag.`, 'INVENTORY_TAG ' + pilot.old, 'context_history')
      await appendFile(receiptPath, JSON.stringify({ threadId, recallTurn, recallVerified: true }) + '\n')
    }
    if (process.argv.includes('--native')) {
      const compact = await nativeCompaction(threadId)
      const events = await apiCompactionEvents(store, threadId)
      const receipt = { threadId, nativeCompactTurn: compact.id, status: compact.status, gatewayObserved: events.length > 0 }
      console.log(JSON.stringify(receipt))
      await appendFile(receiptPath, JSON.stringify(receipt) + '\n')
      if (compact.status !== 'completed' || !events.length) throw new Error('The actual Codex compaction did not satisfy the gateway check')
    }
    store.db.close()
  }
  }
} finally {
  lines.close()
  app.stdin.end()
}

async function apiCompactionEvents(store, threadId) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const events = store.status(threadId, 20).activity.filter(event => event.kind === 'native_compaction')
    if (events.length) return events
    await delay(500)
  }
  return []
}

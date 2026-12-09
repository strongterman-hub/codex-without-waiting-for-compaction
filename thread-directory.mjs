import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { win32, posix } from 'node:path'
import { createInterface } from 'node:readline'

const providerIds = ['t_context_curator', 't_local_pilot']
const testReceipt = new URL('./desktop-curator.jsonl', import.meta.url)
const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function verificationSessions() {
  const contents = await readFile(testReceipt, 'utf8').catch(() => '')
  const sessions = new Map()
  for (const line of contents.split(/\r?\n/).filter(Boolean)) {
    try {
      const receipt = JSON.parse(line)
      if (identifier.test(receipt.threadId) && typeof receipt.title === 'string') sessions.set(receipt.threadId, receipt.title)
    } catch { /* Another process may still be appending the last line. */ }
  }
  return sessions
}

export function codexDirectory(ids, searchTerm = '', binary = process.env.CODEX_CURATOR_CODEX_EXE || 'codex.exe') {
  return new Promise(resolve => {
    const app = spawn(binary, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const lines = createInterface({ input: app.stdout })
    const found = new Map()
    const waiting = new Set([1])
    let settled = false
    const timer = setTimeout(finish, 5000)

    function finish() {
      if (settled) return
      settled = true
      clearTimeout(timer)
      lines.close()
      app.stdin.end()
      resolve(found)
    }

    function send(method, id, params) {
      if (id !== undefined) waiting.add(id)
      app.stdin.write(JSON.stringify({ method, id, params }) + '\n')
    }

    function record(thread) {
      if (!identifier.test(thread?.id) || thread.ephemeral) return
      const record = {
        id: thread.id, provider: thread.modelProvider, title: thread.name || thread.preview?.slice(0, 84),
        cwd: thread.cwd, updated: thread.updatedAt * 1000 || 0,
        sessionId: identifier.test(thread.sessionId) ? thread.sessionId : thread.id,
      }
      found.set(thread.id, record)
      if (identifier.test(thread.sessionId)) found.set(thread.sessionId, record)
    }

    app.on('error', finish)
    app.on('exit', finish)
    app.stdin.on('error', finish)
    lines.on('line', line => {
      if (settled) return
      let message
      try { message = JSON.parse(line) } catch { return }
      if (!waiting.delete(message.id)) return
      if (message.id === 1 && message.result) {
        send('initialized')
        send('thread/list', 2, { modelProviders: providerIds, limit: 100 })
        send('thread/list', 3, { modelProviders: [], limit: 30, ...(searchTerm && { searchTerm }) })
        ids.forEach((threadId, index) => send('thread/read', index + 4, { threadId, includeTurns: false }))
      } else if (message.result?.thread) {
        record(message.result.thread)
      } else if (Array.isArray(message.result?.data)) {
        for (const thread of message.result.data) record(thread)
      }
      if (!waiting.size) finish()
    })
    send('initialize', 1, { clientInfo: { name: 'context-curator-directory', version: '0.1.0' } })
  })
}

function projectFolder(cwd) {
  if (!cwd || typeof cwd !== 'string') return null
  return cwd.includes('\\') ? win32.basename(cwd) || cwd : posix.basename(cwd) || cwd
}

export function describeSessions(tracked, desktop, tests) {
  const result = []
  const matched = new Set()
  for (const entry of tracked) {
    const found = desktop.get(entry.id)
    if (found) matched.add(found.id)
    const testTitle = tests.get(entry.id)
    result.push({
      ...entry,
      title: found?.title || testTitle || '尚未匹配的会话',
      project: projectFolder(found?.cwd),
      chatId: found?.id ?? null,
      kind: found ? 'chat' : testTitle ? 'test' : 'unmatched',
      usingCurator: Boolean(found && found.provider === 't_context_curator'),
      tracked: true,
    })
  }
  for (const thread of desktop.values()) {
    if (matched.has(thread.id)) continue
    matched.add(thread.id)
    result.push({
      id: thread.sessionId || thread.id, updated: thread.updated, title: thread.title || '新聊天',
      project: projectFolder(thread.cwd), chatId: thread.id,
      kind: thread.provider === 't_local_pilot' ? 'pilot' : 'chat', tracked: false,
      usingCurator: thread.provider === 't_context_curator',
    })
  }
  const order = { chat: 0, pilot: 1, test: 2, unmatched: 3 }
  return result.sort((a, b) => order[a.kind] - order[b.kind] || b.updated - a.updated)
}

export class ThreadDirectory {
  #desktop = new Map()
  #tests = new Map()
  #checkedAt = 0
  #pending
  #trackedKey

  async list(tracked, requested = '', search = '') {
    const ids = new Set(tracked.map(entry => entry.id))
    if (identifier.test(requested)) ids.add(requested)
    const key = JSON.stringify([[...ids].sort(), search])
    if (!this.#pending && (this.#trackedKey !== key || Date.now() - this.#checkedAt >= 12_000)) {
      this.#pending = Promise.all([codexDirectory([...ids], search), verificationSessions()])
        .then(([desktop, tests]) => {
          this.#desktop = desktop
          this.#tests = tests
          this.#trackedKey = key
          this.#checkedAt = Date.now()
        })
        .finally(() => { this.#pending = null })
    }
    await this.#pending
    return describeSessions(tracked, this.#desktop, this.#tests)
  }
}

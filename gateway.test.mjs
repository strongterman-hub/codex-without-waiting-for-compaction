import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

for (const writes of [true, false]) test(`Windows gateway filters and retrieves originals with memory writes ${writes ? 'on' : 'off'}`, {
  skip: process.platform !== 'win32', timeout: 25000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'curator-http-'))
  const foreground = [], reviews = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw)
    let text = 'done'
    if (body.instructions?.startsWith('Analyze the foreground')) {
      const packet = JSON.parse(body.input[0].content[0].text)
      reviews.push({ instructions: body.instructions, packet, tools: body.tools, session: req.headers.session_id })
      text = JSON.stringify({
        current_goal: { status: 'clear', summary: 'Verify', constraints: [], evidence_refs: ['source:0'] },
        index_updates: writes ? { themes: [{ name: 'Project', scope: 'Testing' }],
          experiences: [{ object: 'Original record', theme_ref: 0, goal: 'inspect', actions: 'read',
            circumstances: 'earlier test', constraints: 'none', outcomes: 'completed' }],
          associations: [{ refs: ['S1'], experience_refs: [0] }] } : undefined,
        offload: { subgoal: 'verify', groups: [{ through: 'S1', subgoal: 'inspect', approach: 'read' },
          { through: 'S2', subgoal: 'verify', approach: 'test' }],
          items: [{ ref: 'S1', kind: 'obsolete', reason: 'replaced', evidence_refs: ['S2'] }] },
      })
    } else foreground.push(body)
    const response = { output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
      usage: { input_tokens: foreground.length === 1 ? 180000 : 1000, output_tokens: 20 } }
    const wire = 'data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n'
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': Buffer.byteLength(wire) })
    res.end(wire)
  })
  const upstream = await listen(server)
  let child
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit')
      child.kill()
      await done
    }
    server.closeAllConnections()
    server.close()
    await rm(directory, { force: true, recursive: true, maxRetries: 3 })
  })
  // Only the disposable copy uses a loopback endpoint. Never expose an
  // upstream override on the installed, authenticated gateway.
  const root = new URL('.', import.meta.url)
  for (const name of await readdir(root)) {
    if (name === 'vendor' || name.endsWith('.mjs') && !name.endsWith('.test.mjs')) {
      await cp(new URL(name, root), join(directory, name), { recursive: true })
    }
  }
  const script = join(directory, 'gateway.mjs')
  const source = await readFile(script, 'utf8')
  const production = 'https://chatgpt.com/backend-api/codex'
  assert.ok(source.includes(production))
  await writeFile(script, source.replace(production, 'http://127.0.0.1:' + upstream))
  const probe = createServer()
  const port = await listen(probe)
  await new Promise(resolve => probe.close(resolve))
  child = spawn(process.execPath, [script, String(port)], { cwd: directory, windowsHide: true,
    env: { ...process.env, CODEX_CURATOR_STATE: directory, NO_PROXY: '127.0.0.1' }, stdio: 'ignore' })
  const base = 'http://127.0.0.1:' + port
  async function waitFor(check) {
    for (let n = 0; n < 150; n++) {
      assert.equal(child.exitCode, null)
      if (await check()) return
      await delay(30)
    }
    assert.fail('gateway did not reach expected state')
  }
  await waitFor(() => fetch(base + '/health').then(r => r.json()).then(r => r.snapshotReview).catch(() => false))
  const session = randomUUID()
  const status = () => fetch(base + '/curator/status?session=' + session).then(r => r.json())
  assert.equal((await status()).policy.writeLongTermMemory, true)
  if (!writes) {
    const saved = await fetch(base + '/curator/settings?session=' + session, {
      method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ writeLongTermMemory: false }),
    })
    assert.equal(saved.status, 200)
    assert.equal((await status()).policy.writeLongTermMemory, false)
  }
  const invoke = async input => {
    const result = await fetch(base + '/full/backend-api/codex/responses', {
      method: 'POST', headers: { authorization: 'Bearer local-fixture', session_id: session },
      body: JSON.stringify({ input, model: 'fixture', stream: true }),
    })
    assert.equal(result.status, 200)
    assert.match(await result.text(), /response.completed/)
  }
  const user = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
  const input = [user('Verify the current build'),
    { type: 'function_call', name: 'read', arguments: '{}', call_id: 'a' },
    { type: 'function_call_output', call_id: 'a', output: 'prior-result' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'verified' }] }]
  await invoke(input)
  await waitFor(async () => (await status()).activity.some(row => row.kind === 'completed'))
  assert.equal(reviews.length, 1)
  assert.deepEqual(reviews[0].tools.map(tool => tool.name), ['context_history'])
  assert.equal(reviews[0].session, undefined)
  assert.equal(reviews[0].instructions.includes('index_updates'), writes)
  assert.equal('assignments' in reviews[0].packet, writes)
  const next = user('A new request')
  await invoke([...input, next])
  await waitFor(async () => (await status()).archived === 1)
  assert.deepEqual(foreground.map(entry => entry.input), [input, [input[0], input[3], next]])
  const query = writes ? 'Original' : 'prior-result'
  const history = await fetch(base + '/curator/history?session=' + session + '&q=' + query)
  assert.match(await history.text(), /prior-result/)
})

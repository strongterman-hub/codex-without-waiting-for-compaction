import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { ReviewSchedule } from './vendor/dsh-context-curator/review.mjs'
import { CuratorRuntime, CuratorStore, requestIdentity } from './runtime.mjs'
import { readEvidence } from './workspace.mjs'
import { ModelCatalog } from './model-catalog.mjs'

const session = '0048be2a-ab16-4eef-8b37-1d4f0cdb2c88'
const message = (role, text) => ({ type: 'message', role,
  content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
const closed = message('user', 'Earlier inventory ZIRCON-1440 is closed. ' + 'A historical entry. '.repeat(65))
const goal = message('user', 'Current release: retain QA-NEW-7342 and prepare the release manifest.')
const usage = { input_tokens: 420, input_tokens_details: { cached_tokens: 32 }, output_tokens: 120 }
const payload = input => ({ model: 'fixture', input, tools: [] })
const identity = { session, turn: 'fixture-turn' }
const original = [closed, { type: 'function_call', name: 'read', call_id: 'old-call', arguments: '{}' },
  { type: 'function_call_output', call_id: 'old-call', output: 'complete' }, message('assistant', 'Inventory closed.'), goal]

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-curator-test-'))
  const store = new CuratorStore(directory)
  t.after(() => {
    store.db.close()
    for (const suffix of ['', '-wal', '-shm']) rmSync(join(directory, 'curator.sqlite' + suffix), { force: true })
    rmdirSync(directory)
  })
  store.setPolicy(session, { reviewMode: 'two-stage', capacityTriggerPercent: 20, windowTokens: 1024, pressurePercent: 98 })
  return { store, runtime: new CuratorRuntime(store) }
}

const ask = async (_model, _instructions, packet, stage) => {
  const first = packet.working_view.find(unit => !unit.protected)
  const analysis = {
    current_goal: { status: 'clear', summary: 'Finish release', constraints: [], evidence_refs: [packet.dialogue.at(-1).ref] },
    index_updates: { themes: [{ name: 'Inventory', scope: 'Closed inventory' }],
      experiences: [{ object: 'Closed ZIRCON-1440 inventory', theme_ref: 0 }],
      associations: [{ refs: [first.ref], experience_refs: [0] }] },
  }
  const offload = { keep_refs: [], offload_refs: [first.ref], uncertain_refs: [], reason: 'The inventory is complete.' }
  const text = stage === 'analysis' || stage === 'analysis_repair' ? analysis
    : stage === 'unified' ? { ...analysis, offload } : offload
  return { text: JSON.stringify(text), usage, elapsedMs: 1 }
}

async function until(check) {
  for (let tries = 0; tries < 100; tries++) {
    const value = check()
    if (value) return value
    await delay(5)
  }
  throw new Error('Test worker did not settle')
}

test('capacity re-arms only the watermarks crossed by an adopted reduction', () => {
  const schedule = new ReviewSchedule()
  const before = { tokens: 54, window: 100, nativeThreshold: 90, boundary: 'a' }
  schedule.observe({ ...before, step: 0 })
  schedule.admit(schedule.eligible(before, true))
  const after = { ...before, tokens: 43 }
  schedule.rearmAfterReduction(before, after)
  assert.deepEqual(schedule.snapshot().consumed, [30, 40])
  assert.deepEqual(schedule.eligible({ ...after, tokens: 50 }, true).watermarks, [50])
  const exposure = schedule.snapshot().exposure
  schedule.observe({ ...before, step: 0 })
  assert.equal(schedule.snapshot().exposure, exposure)
})

test('status shows audit events in the same request window as occupancy samples', t => {
  const { store } = fixture(t)
  for (let request = 1; request <= 110; request++) {
    store.event(session, 'applied', { request })
    store.event(session, 'sample', { request })
  }
  store.event(session, 'completed', { request: 110 })
  store.event('other-session', 'failure')
  store.db.exec('UPDATE events SET time=1000')

  for (const limit of [20, 50, 100]) {
    const { samples, activity } = store.status(session, limit)
    assert.equal(samples.length, limit)
    assert.equal(activity[0].kind, 'completed')
    assert.deepEqual(activity.slice(1).map(entry => entry.request), samples.map(sample => sample.request).reverse())
    assert.equal(samples[0].request, 111 - limit)
  }
  assert.deepEqual(store.status('other-session', 50).samples, [])
  assert.equal(store.status('other-session', 50).activity[0].kind, 'failure')
})

test('base64 from tool images does not trigger pressure and measured usage drives occupancy and exposure', async t => {
  const { store, runtime } = fixture(t)
  store.setPolicy(session, { capacityTriggerPercent: 30, windowTokens: 475_000, pressurePercent: 80 })
  const state = store.load(session)
  state.scale = 0.25
  store.save(session, state)
  const screenshot = size => ({ type: 'custom_tool_call_output', call_id: 'screenshot', output: [
    { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(size) },
  ] })
  const withImage = size => payload([...original.slice(0, -1),
    { type: 'custom_tool_call', name: 'screenshot', call_id: 'screenshot', input: '' }, screenshot(size), goal])
  let reviews = 0
  const reviewOnce = (...args) => { reviews++; return ask(...args) }
  const small = await runtime.prepare('responses', withImage(400), identity, reviewOnce)
  const large = await runtime.prepare('responses', withImage(7_000_000), identity, reviewOnce)
  assert.equal(large.after.tokens, small.after.tokens)
  assert.equal(large.pressure, false)
  runtime.accepted(large, { input_tokens: 106_148 })
  const status = store.status(session, 20)
  assert.equal(status.samples[0].actualTokens, 106_148)
  assert.equal(status.samples[0].occupancy, 106_148 / 475_000)
  assert.equal(status.schedule.exposure, 106_148 / 475_000)
  assert.equal(reviews, 0)
})

test('offload only removes complete exchanges, survives reopen, and retains originals for explicit lookup', async t => {
  const { store, runtime } = fixture(t)
  assert.equal(requestIdentity(new Headers({ session_id: session }), {}).session, session)
  const first = await runtime.prepare('responses', payload(original), identity, ask)
  assert.equal(first.removed.length, 0)
  runtime.accepted(first, usage)
  runtime.accepted(first, usage)
  await until(() => store.load(session).ready)
  const reopened = new CuratorRuntime(store)
  const secondBody = payload([...original, { type: 'function_call', name: 'read', call_id: 'live-call', arguments: '{}' },
    { type: 'function_call_output', call_id: 'live-call', output: 'still needed' }])
  const second = await reopened.prepare('responses', secondBody, identity, ask)
  assert.deepEqual(second.removed, [0, 1, 2, 3])
  assert.deepEqual(second.body, payload(secondBody.input.slice(4)))
  assert.match(JSON.stringify(second.body), /live-call/)
  assert.match(JSON.stringify(second.body), /QA-NEW-7342/)
  assert.doesNotMatch(JSON.stringify(second.body), /ZIRCON-1440|old-call/)
  reopened.rejected(second)
  assert.equal(store.load(session).archive.length, 0)
  const retry = await reopened.prepare('responses', secondBody, identity, ask)
  reopened.accepted(retry, usage)
  assert.equal(store.load(session).archive.length, 1)
  assert.equal(store.status(session, 50).samples.length, 2)
  const found = store.lookup(session, { query: 'ZIRCON-1440' })
  assert.match(JSON.stringify(found), /ZIRCON-1440.*old-call/s)
  const thirdBody = payload([...original, message('assistant', 'Release ready.'), message('user', 'Continue the separate next task.')])
  const third = await new CuratorRuntime(store).prepare('responses', thirdBody, identity, ask)
  assert.deepEqual(third.body, payload(thirdBody.input.slice(4)))
})

test('a native compaction request waits for the existing job across tasks and retains its stale proposal', async t => {
  const { store, runtime } = fixture(t)
  let release
  const held = new Promise(resolve => { release = resolve })
  const slow = async (...args) => { await held; return ask(...args) }
  const first = await runtime.prepare('responses', payload(original), identity, slow)
  runtime.accepted(first, usage)
  const later = payload([...original, message('assistant', 'Done.'), message('user', 'Switch to task B.'), { type: 'compaction_trigger' }])
  let advanced = false
  const waiting = runtime.prepare('responses', later, { ...identity, turn: 'task-b' }, slow).then(value => { advanced = true; return value })
  await delay(15)
  assert.equal(advanced, false)
  release()
  const result = await waiting
  assert.equal(result.removed.length, 0)
  runtime.accepted(result, usage)
  const activity = store.status(session, 20).activity
  assert.ok(activity.some(entry => entry.kind === 'skipped' && entry.reason === 'goal_changed'))
  assert.ok(activity.some(entry => entry.kind === 'native_compaction'))
  assert.equal(store.lookup(session, { query: 'ZIRCON' }).length, 1)
})

test('an invalid structured reply receives one tool-free correction', async t => {
  const { store, runtime } = fixture(t)
  const observed = []
  const correcting = (...args) => {
    observed.push([args[3], Boolean(args[4]?.lookup)])
    return args[3] === 'analysis' ? { text: '{', usage } : ask(...args)
  }
  runtime.accepted(await runtime.prepare('responses', payload(original), identity, correcting), usage)
  await until(() => store.load(session).ready)
  assert.deepEqual(observed, [['analysis', true], ['analysis_repair', false], ['offload', true]])
})

test('unified review validates and persists one combined result', async t => {
  const { store, runtime } = fixture(t)
  store.setPolicy(session, { reviewMode: 'unified' })
  const stages = []
  const unified = (...args) => { stages.push(args[3]); return ask(...args) }
  runtime.accepted(await runtime.prepare('responses', payload(original), identity, unified), usage)
  const ready = await until(() => store.load(session).ready)
  assert.equal(ready.units.length, 1)
  assert.deepEqual(stages, ['unified'])
  assert.equal(store.lookup(session, { query: 'ZIRCON' }).length, 1)
})

test('workspace evidence is read-only and rejects a path outside the configured folder', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-curator-evidence-'))
  const root = join(directory, 'project')
  mkdirSync(root)
  const inside = join(root, 'release.txt')
  const outside = join(directory, 'outside.txt')
  writeFileSync(inside, 'QA-LAGOON-4086')
  writeFileSync(outside, 'Outside')
  t.after(() => {
    rmSync(inside)
    rmSync(outside)
    rmdirSync(root)
    rmdirSync(directory)
  })
  assert.match(await readEvidence(root, 'release.txt'), /QA-LAGOON-4086/)
  await assert.rejects(readEvidence(root, '../outside.txt'), /outside the selected project/)
  await assert.rejects(readEvidence(root, outside), /relative path/)
})

test('model catalog buffers the full response, keeps picker options, and coalesces requests by account', async () => {
  const model = {
    slug: 'fixture', supported_reasoning_levels: [{ effort: 'high' }],
    service_tiers: [{ id: 'priority', name: 'Fast' }],
  }
  const wire = Buffer.from(JSON.stringify({ models: [model] }))
  let requests = 0
  const catalog = new ModelCatalog(async (path, options) => {
    assert.equal(path, 'models?client_version=0.173.0')
    assert.equal(options.headers.get('accept'), 'application/json')
    requests++
    return {
      status: 200, headers: new Headers({ 'cache-control': 'private, max-age=60' }),
      body: Readable.from([wire.subarray(0, 20), wire.subarray(20)]),
    }
  })
  const search = '?client_version=0.173.0'
  const firstAccount = new Headers({ authorization: 'Bearer local-test-1', 'chatgpt-account-id': 'account-1' })
  const secondAccount = new Headers({ authorization: 'Bearer local-test-1', 'chatgpt-account-id': 'account-2' })
  const [first, retry] = await Promise.all([catalog.get(search, firstAccount), catalog.get(search, firstAccount)])
  assert.equal(requests, 1)
  assert.deepEqual(JSON.parse(first.body).models, [model])
  assert.deepEqual(retry.body, first.body)
  await catalog.get(search, secondAccount)
  assert.equal(requests, 2)
  assert.equal((await catalog.get(search, new Headers())).status, 401)
})

test('model catalog respects upstream cache controls', async () => {
  let requests = 0
  const catalog = new ModelCatalog(async () => {
    requests++
    return {
      status: 200, headers: new Headers({ 'cache-control': 'no-store' }),
      body: Readable.from([Buffer.from('{"models":[]}')]),
    }
  })
  const headers = new Headers({ authorization: 'Bearer local-test' })
  await catalog.get('', headers)
  await catalog.get('', headers)
  assert.equal(requests, 2)
})

for (const reviewMode of ['two-stage', 'unified']) {
  test(reviewMode + ' can offload without generating or updating long-term memory', async t => {
    const { runtime, store } = fixture(t)
    store.setPolicy(session, { reviewMode, writeLongTermMemory: false })
    const requests = []
    const off = async (...args) => {
      requests.push(args.slice(1, 4))
      const result = await ask(...args)
      const parsed = JSON.parse(result.text)
      delete parsed.index_updates
      return { ...result, text: JSON.stringify(parsed) }
    }
    runtime.accepted(await runtime.prepare('responses', payload(original), identity, off), usage)
    const ready = await until(() => store.load(session).ready)
    assert.equal(ready.units.length, 1)
    assert.equal(requests.length, reviewMode === 'two-stage' ? 2 : 1)
    assert.doesNotMatch(JSON.stringify(requests), /index_updates|prior_index|experience_refs|indexed|index coverage/)
    assert.deepEqual(store.load(session).index.experiences, {})
    const next = await new CuratorRuntime(store).prepare('responses', payload(original), identity, off)
    assert.deepEqual(next.removed, [0, 1, 2, 3])
    assert.deepEqual(next.body.input, [goal])
  })
}

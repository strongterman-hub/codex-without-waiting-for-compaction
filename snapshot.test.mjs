import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { CuratorRuntime, CuratorStore } from './runtime.mjs'
import { workingView } from './curator.mjs'
import { captureSnapshot, hasSnapshotMaterial, reviewSnapshot } from './snapshot.mjs'
import { emptyIndex } from './vendor/dsh-context-curator/review.mjs'

const session = '12c0bc7a-e699-4d3e-8129-c948fe16f6e0'
const msg = (role, text) => ({ type: 'message', role,
  content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] })
const request = input => ({ model: 'local-fixture', input })
const call = call_id => ({ type: 'function_call', name: 'read', call_id, arguments: '{}' })
const output = (call_id, output) => ({ type: 'function_call_output', call_id, output })
const input = [
  msg('user', 'Compare the two builds.'), msg('developer', 'Do not change the workspace.'),
  { type: 'reasoning', encrypted_content: 'PRIVATE' }, call('a'), call('b'),
  output('b', 'B: old'), output('a', 'A: ' + 'z'.repeat(5000) + '-tail'),
  call('c'), output('c', 'current result'),
]
const usage = { input_tokens: 2000, output_tokens: 10 }
const view = items => workingView(items, { completeToolExchanges: true })
const capture = items => captureSnapshot(view(items), [], {}, emptyIndex())
function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-snapshot-'))
  const store = new CuratorStore(directory)
  t.after(() => { store.db.close(); rmSync(directory, { recursive: true, force: true }) })
  assert.equal(store.policy(session).reviewMode, 'snapshot')
  store.setPolicy(session, { windowTokens: 8000, capacityTriggerPercent: 20, workspaceRoot: directory })
  return { runtime: new CuratorRuntime(store), store }
}
function decision(packet, target = 'S1') {
  const goal = packet.exchanges.at(-1).instruction
  return {
    current_goal: { status: 'clear', summary: 'Compare', constraints: [], evidence_refs: [goal] },
    index_updates: { themes: [{ name: 'Builds', scope: 'release' }],
      experiences: [{ object: 'Earlier builds', theme_ref: 0, goal: 'inspect', actions: 'read',
        circumstances: 'prior run', constraints: 'read-only', outcomes: 'superseded' }],
      associations: [{ refs: [target], experience_refs: [0] }] },
    offload: { subgoal: 'compare',
      groups: packet.current_steps.map(through => ({ through, subgoal: through, approach: 'check' })),
      items: [{ ref: target, kind: 'obsolete', reason: 'superseded', evidence_refs: [goal] }] },
  }
}
async function settle(store) {
  for (let i = 0; i < 120; i++) {
    const current = store.load(session)
    if (!current.active) return current
    await delay(5)
  }
  assert.fail('review did not finish')
}
const answer = (_model, _rules, packet) => ({ text: JSON.stringify(decision(packet)), usage })

test('snapshot preserves parallel calls as a step and replays only accepted edits after a new task', async t => {
  const { runtime, store } = setup(t)
  let observed
  const ask = (...args) => {
    const [, , packet, stage, options] = args
    const [part] = options.lookup({ ref: 'source:6' })
    const [tail] = options.lookup({ ref: 'source:6', offset: part.next_offset })
    observed = { stage, packet, tail, root: options.workspaceRoot, state: store.load(session).active }
    return answer(...args)
  }
  runtime.accepted(await runtime.prepare('responses', request(input), { session }, ask), usage)
  const { ready } = await settle(store)
  assert.equal(ready.units.length, 1)
  assert.equal(observed.stage, 'snapshot')
  assert.equal(observed.root, undefined)
  assert.match(observed.tail.original, /-tail/)
  assert.doesNotMatch(JSON.stringify(observed.state), /PRIVATE|Do not change|z{600}/)
  assert.deepEqual(observed.packet.steps.S1, ['source:3', 'source:4', 'source:5', 'source:6'])
  const next = [...input, msg('assistant', 'Done'), msg('user', 'New task'), call('fresh'), output('fresh', 'keep')]
  const reopened = new CuratorRuntime(store)
  const context = await reopened.prepare('responses', request(next), { session }, answer)
  assert.deepEqual(context.removed, [2, 3, 4, 5, 6])
  assert.deepEqual(context.body.input, [...input.slice(0, 2), ...next.slice(7)])
  reopened.rejected(context)
  assert.equal(store.load(session).archive.length, 0)
  const retry = await reopened.prepare('responses', request(next), { session }, answer)
  reopened.accepted(retry, { input_tokens: 10 })
  assert.equal(store.load(session).archive.length, 1)
  const after = await new CuratorRuntime(store).prepare('responses', request(next), { session }, answer)
  assert.deepEqual(after.body, context.body)
  const [entry] = store.lookup(session, { query: 'Builds' })
  assert.equal(entry.outcomes, 'superseded')
  assert.equal(entry.originals.length, 4)
  assert.doesNotMatch(JSON.stringify(entry), /PRIVATE/)
})

test('changed output or changed user invalidates the entire step', async t => {
  const { runtime, store } = setup(t)
  runtime.accepted(await runtime.prepare('responses', request(input), { session }, answer), usage)
  const frozen = await settle(store)
  assert.equal(frozen.ready.units.length, 1)
  for (const [pos, item] of [[5, output('b', 'changed')], [0, msg('user', 'Changed goal')]]) {
    store.save(session, frozen)
    const changed = input.with(pos, item)
    const ctx = await new CuratorRuntime(store).prepare('responses', request(changed), { session }, answer)
    assert.equal(ctx.removed.length, 0)
    assert.deepEqual(ctx.body.input, changed)
    assert.equal(store.status(session, 20).activity[0].reason, 'source_changed')
  }
})

test('missing, mixed, duplicate or media outputs and the latest step are never editable', () => {
  for (const changed of [
    input.with(6, output('b','duplicate')), input.with(6, { ...output('a','wrong'), type: 'custom_tool_call_output' }),
    input.with(6, output('a', [{ type: 'input_image', image_url: 'data:PRIVATE' }])),
    input.with(4, call('a')), input.slice(0, 6), [input[0], call('a'), output('a','latest')],
  ]) {
    assert.equal(hasSnapshotMaterial(view(changed), []), false)
    assert.doesNotMatch(JSON.stringify(capture(changed)), /PRIVATE/)
  }
})

test('an earlier whole exchange can be removed while the newest reply and host messages stay visible', async t => {
  const { store, runtime } = setup(t)
  const items = [msg('user','old'), msg('system','host'), msg('assistant','resolved'),
    msg('user','new'), msg('assistant','latest')]
  const ask = (_model, _rules, packet) => ({ text: JSON.stringify(decision(packet, packet.exchanges[0].whole_exchange)), usage })
  runtime.accepted(await runtime.prepare('responses', request(items), { session }, ask), usage)
  assert.equal((await settle(store)).ready.units[0].kind, 'exchange')
  const next = await runtime.prepare('responses', request([...items, msg('user', 'continue')]), { session }, ask)
  assert.deepEqual(next.removed, [0, 2])
})

test('failed partition repair keeps the index and cannot substitute new removal targets', async () => {
  for (const retain of [[], ['S1'], ['S2']]) {
    const stages = []
    const result = await reviewSnapshot(capture(input), (_rules, packet, stage, options) => {
      stages.push([stage, Boolean(options?.lookup)])
      if (stage === 'group_repair') return JSON.stringify({ ends: ['S1', 'S2'], retain })
      const d = decision(packet)
      d.offload.groups[0].through = 'source:5'
      return JSON.stringify(d)
    }, { priorIndex: emptyIndex(), jobId: 'test', checkpoint: {}, save() {} })
    assert.deepEqual(stages, [['snapshot',true],['group_repair',false]])
    assert.equal(Object.keys(result.index.experiences).length, 1)
    assert.equal(result.units.length, retain.length ? 0 : 1)
  }
})

test('malformed review gets one tool-free repair and leaves originals intact on failure', async t => {
  const { runtime, store } = setup(t)
  const stages = []
  const ask = (_model, _rules, _packet, stage, options) => {
    stages.push([stage, Boolean(options.lookup)])
    return { text: '{', usage }
  }
  runtime.accepted(await runtime.prepare('responses', request(input), { session }, ask), usage)
  const state = await settle(store)
  assert.deepEqual(stages, [['snapshot',true],['snapshot_repair',false]])
  assert.equal(state.archive.length, 0)
  assert.ok(!state.ready)
  assert.equal(store.status(session, 20).activity[0].kind, 'failure')
})

test('recovery resumes a frozen review without adding later messages to its input', async t => {
  const { store } = setup(t)
  const state = store.load(session)
  state.active = { snapshot: capture(input), id: 'resume', model: 'fixture', index: state.index, checkpoint: {} }
  store.save(session, state)
  let packet
  const runtime = new CuratorRuntime(store)
  const later = [...input, msg('user', 'later-message')]
  const ask = (...args) => { packet = args[2]; return answer(...args) }
  await runtime.prepare('responses', request(later), { session }, ask)
  assert.equal((await settle(store)).ready.units.length, 1)
  assert.doesNotMatch(JSON.stringify(packet), /later-message/)
  const ctx = await runtime.prepare('responses', request(later), { session }, ask)
  assert.equal(ctx.body.input.at(-1).content[0].text, 'later-message')
  assert.deepEqual(ctx.removed, [2, 3, 4, 5, 6])
})

test('history lookup pages through every source of a long indexed exchange', t => {
  const { store } = setup(t)
  const state = store.load(session)
  state.index.experiences.example = { object: 'Earlier runs', outcomes: 'verified' }
  for (let i = 0; i < 6; ++i) {
    const key = 'source:' + i
    state.index.associations[key] = ['example']
    store.remember(session, key, msg('assistant', 'row ' + i))
  }
  store.save(session, state)
  const [first] = store.lookup(session, { query: 'verified' })
  assert.equal(first.next_source_offset, 4)
  const [last] = store.lookup(session, { ref: first.ref, source_offset: first.next_source_offset })
  assert.deepEqual(last.originals.map(row => row.source), ['source:4','source:5'])
  assert.equal(last.next_source_offset, undefined)
})

test('memory policy defaults on, inherits per field and rejects non-booleans', t => {
  const { store } = setup(t)
  assert.equal(store.policy(session).writeLongTermMemory, true)
  store.setPolicy('', { writeLongTermMemory: false })
  assert.equal(store.policy(session).writeLongTermMemory, false)
  assert.equal(store.policy(session).windowTokens, 8000)
  assert.throws(() => store.setPolicy(session, { writeLongTermMemory: 'false' }), RangeError)
  store.setPolicy(session, { writeLongTermMemory: true })
  assert.equal(store.policy(session).writeLongTermMemory, true)
  assert.equal(store.policy('').writeLongTermMemory, false)
})

test('offload-only snapshot survives policy changes and restart, with searchable unindexed originals', async t => {
  const { runtime, store } = setup(t)
  const state = store.load(session)
  state.index.experiences.old = { object: 'old memory', theme_ref: 'before' }
  state.index.associations[view(input).get('view:1').sources[0]] = ['old']
  store.save(session, state)
  store.setPolicy(session, { writeLongTermMemory: false })
  const requests = []
  const run = (_model, rules, packet, stage) => {
    requests.push({ rules, packet, stage })
    store.setPolicy(session, { writeLongTermMemory: true })
    const reply = decision(packet)
    delete reply.index_updates
    return { text: JSON.stringify(reply), usage }
  }
  runtime.accepted(await runtime.prepare('responses', request(input), { session }, run), usage)
  const saved = await settle(store)
  assert.deepEqual(saved.index, state.index)
  assert.equal(saved.ready.units.length, 1)
  assert.equal(requests.length, 1)
  assert.doesNotMatch(requests[0].rules, /index|theme|experience/i)
  assert.ok(!('labels' in requests[0].packet || 'assignments' in requests[0].packet))
  assert.deepEqual(store.lookup(session, { query: 'B: old' }), [])
  const reopened = new CuratorRuntime(store)
  const next = [...input, msg('assistant', 'Done'), msg('user', 'Next')]
  const context = await reopened.prepare('responses', request(next), { session }, answer)
  assert.deepEqual(context.removed, [2, 3, 4, 5, 6])
  reopened.accepted(context, { input_tokens: 10 })
  const [found] = store.lookup(session, { query: 'b: OLD' })
  assert.match(found.original, /B: old/)
  assert.match(store.lookup(session, { query: '-tail' })[0].original, /-tail/)
  assert.equal(store.lookup(session, { ref: found.source })[0].original, found.original)
  assert.deepEqual(store.lookup(session, { query: 'PRIVATE' }), [])
  assert.deepEqual(store.lookup(session, { query: 'B: old' }, false), [])
  assert.deepEqual(store.lookup(session.replace(/^1/, '2'), { query: 'B: old' }), [])
  assert.equal(store.lookup(session, { query: 'old memory' })[0].ref, 'old')
  assert.deepEqual(store.load(session).index, state.index)
})

test('snapshot repair cannot re-enable memory writes or remove a changed step', async t => {
  const { runtime, store } = setup(t)
  store.setPolicy(session, { writeLongTermMemory: false })
  const stages = []
  const run = (_model, rules, packet, stage) => {
    stages.push([stage, rules])
    if (stage === 'snapshot') return { text: '{}', usage }
    return { text: JSON.stringify(decision(packet)), usage }
  }
  runtime.accepted(await runtime.prepare('responses', request(input), { session }, run), usage)
  const saved = await settle(store)
  assert.deepEqual(stages.map(([stage]) => stage), ['snapshot', 'snapshot_repair'])
  assert.doesNotMatch(stages[1][1], /index_updates/)
  assert.deepEqual(saved.index, emptyIndex())
  assert.equal(saved.ready.units.length, 1)
  const changed = input.with(5, output('b', 'replacement'))
  const context = await new CuratorRuntime(store).prepare('responses', request(changed), { session }, answer)
  assert.deepEqual(context.removed, [])
})

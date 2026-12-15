import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ReviewSchedule, emptyIndex, triggerPacket } from './vendor/dsh-context-curator/review.mjs'
import { hash, review, workingView } from './curator.mjs'
import { captureSnapshot, hasSnapshotMaterial, reviewSnapshot, snapshotMatches } from './snapshot.mjs'

export const defaults = {
  exposureThreshold: 7.2, capacityTriggerPercent: 30, pressurePercent: 80,
  windowTokens: 475_000, reviewMode: 'snapshot', reviewEffort: 'high',
  workspaceRoot: '', writeLongTermMemory: true,
  inputRate: 0, cachedInputRate: 0, outputRate: 0,
}
const sessionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const normalized = value => JSON.stringify(value)
const ephemeralError = error => /upstream_transport|upstream_(408|429|5\d\d)|TimeoutError/.test(error.message ?? '')
  || error.name === 'TimeoutError' || error.name === 'AbortError'
const isHostCompaction = (route, body) => route === 'responses/compact'
  || body.input.some(item => item.type === 'compaction_trigger')

export function requestIdentity(headers, body) {
  let metadata
  try { metadata = JSON.parse(headers.get('x-codex-turn-metadata') ?? '{}') } catch { metadata = {} }
  const session = [headers.get('session_id'), metadata.thread_id, metadata.session_id, body.prompt_cache_key]
    .find(value => typeof value === 'string' && sessionPattern.test(value))
  return session ? { session: session.toLowerCase(), turn: typeof metadata.turn_id === 'string' ? metadata.turn_id : null } : null
}

export function estimateRequest(body) {
  let imageTokens = 0
  const text = JSON.stringify({
    input: body.input, instructions: body.instructions, tools: body.tools,
    tool_choice: body.tool_choice, configuration: body.configuration,
  }, (key, value) => {
    if (key === 'encrypted_content') return undefined
    if (key === 'image_url' && typeof value === 'string') {
      // Image encodings are transport bytes. The actual vision usage arrives with the response.
      imageTokens += 1024
      return undefined
    }
    return value
  })
  let units = 0
  for (const char of text) {
    const value = char.codePointAt(0)
    units += value >= 0x2e80 ? 1 : /[\p{P}\p{S}]/u.test(char) ? 0.5 : 0.25
  }
  return Math.ceil(units) + imageTokens
}

export class CuratorStore {
  constructor(directory = process.env.CODEX_CURATOR_STATE || join(process.env.LOCALAPPDATA || homedir(), 'CodexContextCurator')) {
    mkdirSync(directory, { recursive: true })
    this.db = new DatabaseSync(join(directory, 'curator.sqlite'))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, updated INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, time INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_by_session ON events(session, sequence);
      CREATE TABLE IF NOT EXISTS requests (session TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(session, digest));
      CREATE TABLE IF NOT EXISTS sources (session TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(session, id));
      CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
  }

  load(id) {
    const record = this.db.prepare('SELECT state FROM sessions WHERE id=?').get(id)
    return record ? JSON.parse(record.state) : {
      step: 0, archive: [], index: emptyIndex(),
      usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
    }
  }

  save(id, state) {
    this.db.prepare('INSERT INTO sessions VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,state=excluded.state').run(id, Date.now(), normalized(state))
  }

  event(id, kind, data = {}) {
    this.db.prepare('INSERT INTO events(session,time,kind,data) VALUES(?,?,?,?)').run(id, Date.now(), kind, normalized(data))
  }

  atomic(action) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  first(id, key) {
    return this.db.prepare('INSERT OR IGNORE INTO requests VALUES(?,?)').run(id, key).changes > 0
  }

  remember(id, source, item) {
    if (item.type === 'reasoning') return
    const serialized = normalized(item)
    // Keep textual and tool evidence. Attachments remain in the original Codex transcript.
    const containsAttachment = [item.content, item.output].some(parts =>
      Array.isArray(parts) && parts.some(part => ['input_image', 'input_file', 'input_audio'].includes(part?.type)))
    if (!containsAttachment) this.db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?,?)').run(id, source, serialized)
  }

  policy(id = '') {
    const get = key => JSON.parse(this.db.prepare('SELECT value FROM settings WHERE id=?').get(key)?.value ?? '{}')
    return { ...defaults, ...get(''), ...(id ? get(id) : {}) }
  }

  setPolicy(id, patch) {
    const previous = this.policy(id)
    const next = { ...previous }
    for (const key of Object.keys(defaults)) if (Object.hasOwn(patch, key)) next[key] = patch[key]
    if (!Number.isFinite(next.exposureThreshold) || next.exposureThreshold <= 0 || next.exposureThreshold > 1000
      || !Number.isInteger(next.capacityTriggerPercent) || next.capacityTriggerPercent < 1 || next.capacityTriggerPercent > 99
      || !Number.isInteger(next.pressurePercent) || next.pressurePercent < 1 || next.pressurePercent > 99
      || !Number.isInteger(next.windowTokens) || next.windowTokens < 1024 || next.windowTokens > 10_000_000
      || !['snapshot', 'two-stage', 'unified'].includes(next.reviewMode)
      || !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(next.reviewEffort)
      || typeof next.writeLongTermMemory !== 'boolean'
      || typeof next.workspaceRoot !== 'string' || next.workspaceRoot.length > 500
      || (Object.hasOwn(patch, 'workspaceRoot') && (!id || !sessionPattern.test(id)))
      || ['inputRate', 'cachedInputRate', 'outputRate'].some(key => !Number.isFinite(next[key]) || next[key] < 0)) {
      throw new RangeError('Invalid Curator settings')
    }
    const overrides = JSON.parse(this.db.prepare('SELECT value FROM settings WHERE id=?').get(id)?.value ?? '{}')
    for (const [key, value] of Object.entries(patch)) if (Object.hasOwn(defaults, key)) overrides[key] = value
    this.db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(id, normalized(overrides))
    return this.policy(id)
  }

  sessions() {
    return this.db.prepare('SELECT id, updated FROM sessions ORDER BY updated DESC').all()
  }

  status(id, limit) {
    const state = this.load(id)
    const sampleRows = this.db.prepare(`SELECT * FROM events WHERE session=? AND kind='sample'
      ORDER BY sequence DESC LIMIT ?`).all(id, limit ? limit + 1 : -1)
    // Logs like an offload can be written before the corresponding request sample.
    const afterSequence = limit && sampleRows.length > limit ? sampleRows.pop().sequence : 0
    const activityLimit = limit && sampleRows.length ? -1 : 100
    const activity = this.db.prepare(`SELECT * FROM events WHERE session=? AND sequence>? AND kind IN
      ('triggered','completed','applied','skipped','failure','pressure_wait','native_compaction','repair')
      ORDER BY sequence DESC LIMIT ?`).all(id, afterSequence, activityLimit)
      .map(row => ({ at: row.time, kind: row.kind, ...JSON.parse(row.data) }))
    const samples = sampleRows.reverse().map(row => ({ at: row.time, ...JSON.parse(row.data) }))
    const policy = this.policy(id)
    const usage = state.usage
    const estimate = (Math.max(0, usage.input - usage.cached) * policy.inputRate
      + usage.cached * policy.cachedInputRate + usage.output * policy.outputRate) / 1_000_000
    return { policy, samples, activity, activityWindow: limit ?? null, usage,
      estimatedCost: [policy.inputRate, policy.cachedInputRate, policy.outputRate].some(Boolean) ? estimate : null,
      schedule: state.schedule, archived: state.archive.length,
      job: state.active ? { id: state.active.id, stage: state.active.stage, waiting: Boolean(state.pending) } : null,
    }
  }

  lookup(id, { ref, query, limit = 6, offset = 0, source_offset = 0 } = {}, searchArchive = true) {
    if (!sessionPattern.test(id ?? '')) return []
    const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0
    const sources = this.db.prepare('SELECT text FROM sources WHERE session=? AND id=?')
    const item = source => {
      const row = sources.get(id, source)
      return row && { source, original: row.text.slice(start, start + 4200),
        ...(row.text.length > start + 4200 && { next_offset: start + 4200 }) }
    }
    if (ref?.startsWith('source:')) return [item(ref)].filter(Boolean)
    const { index, archive } = this.load(id)
    const needle = (query ?? '').trim().toLowerCase()
    const matching = Object.entries(index.experiences).filter(([key, entry]) =>
      ref ? key === ref : [entry.object, index.themes[entry.theme_ref]?.name, entry.goal,
        entry.circumstances, entry.constraints, entry.actions, entry.outcomes].join(' ').toLowerCase().includes(needle))
    const cap = Math.max(1, Math.min(Math.trunc(Number(limit)) || 6, 12))
    const first = Number.isSafeInteger(source_offset) && source_offset > 0 ? source_offset : 0
    const results = matching.slice(0, cap).map(([key, entry]) => {
      const links = Object.entries(index.associations).filter(([, refs]) => refs.includes(key))
      return { ...entry, ref: key, theme: index.themes[entry.theme_ref]?.name ?? null,
        originals: links.slice(first, first + 4).map(([source]) => item(source)).filter(Boolean),
        ...(links.length > first + 4 && { next_source_offset: first + 4 }) }
    })
    // Search archived originals that have no experience entry. Keep background lookups
    // scoped to their frozen packet and existing index, even as new requests arrive.
    if (!searchArchive || ref || !needle || results.length >= cap) return results
    const keys = new Set(archive.flatMap(unit => unit.sources).filter(key => !index.associations[key]?.length))
    if (keys.size) {
      const rows = this.db.prepare(`SELECT id, text FROM sources WHERE session=?
        AND id IN (SELECT value FROM json_each(?)) AND instr(lower(text), ?) > 0
        ORDER BY rowid DESC LIMIT ?`).all(id, normalized([...keys]), needle, cap - results.length)
      for (const row of rows) {
        const offset = Math.max(0, row.text.toLowerCase().indexOf(needle) - 400)
        results.push({ source: row.id, original: row.text.slice(offset, offset + 4200), offset,
          ...(row.text.length > offset + 4200 && { next_offset: offset + 4200 }) })
      }
    }
    return results
  }
}

function currentIntent(view) {
  const current = [...view.values()].at(-1)
  if (!current) return null
  const user = current.entries[0].item
  return hash(normalized(user.content))
}

function matchingUnits(view, sets) {
  const snapshots = sets.filter(entry => entry.kind)
  const bySources = new Map(sets.filter(entry => !entry.kind).map(entry => [normalized(entry.sources), entry]))
  const legacy = [...view.values()].flatMap(unit => {
    if (unit.protected) return []
    const indexed = bySources.get(normalized(unit.sources))
    return indexed ? [{ unit, indexed }] : []
  })
  return snapshots.length ? legacy.concat(snapshotMatches(view, snapshots)) : legacy
}

function reviewSource(projected, visible, policy) {
  if (policy.reviewMode === 'snapshot') {
    return hasSnapshotMaterial(projected, visible.removed)
      ? { projected, removed: visible.removed } : null
  }
  const view = workingView(visible.body.input, { completeToolExchanges: true })
  if (![...view.values()].some(unit => !unit.protected)) return null
  return { input: visible.body.input, unified: policy.reviewMode === 'unified', workspaceRoot: policy.workspaceRoot }
}

function addUsage(totals, next = {}) {
  totals.input += Number(next.input_tokens) || 0
  totals.cached += Number(next.input_tokens_details?.cached_tokens) || 0
  totals.output += Number(next.output_tokens) || 0
  totals.reasoning += Number(next.output_tokens_details?.reasoning_tokens) || 0
}

async function waitFor(job, signal) {
  if (!job || !signal) return job
  signal.throwIfAborted()
  let abort
  try {
    const interrupted = new Promise((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })
    return await Promise.race([job, interrupted])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export class CuratorRuntime {
  #sessions = new Map()
  #running = new Map()

  constructor(store) { this.store = store }

  #state(id) {
    if (!this.#sessions.has(id)) this.#sessions.set(id, this.store.load(id))
    return this.#sessions.get(id)
  }

  #schedule(state, id) {
    const policy = this.store.policy(id)
    return new ReviewSchedule(state.schedule, policy.exposureThreshold, policy.capacityTriggerPercent)
  }

  #start(id, state, candidate, ask) {
    if (this.#running.has(id) || state.active) return
    const schedule = this.#schedule(state, id)
    schedule.admit(candidate.trigger)
    state.schedule = schedule.snapshot()
    const { projected, removed, ...job } = candidate
    const writeLongTermMemory = this.store.policy(id).writeLongTermMemory !== false
    if (projected) job.snapshot = captureSnapshot(projected, removed, job.packet, state.index, writeLongTermMemory)
    state.active = { ...job, id: randomUUID(), checkpoint: {}, stage: 'queued', writeLongTermMemory,
      ...(writeLongTermMemory && { index: structuredClone(state.index) }) }
    state.pending = null
    this.store.atomic(() => {
      const view = projected ?? workingView(candidate.input, { completeToolExchanges: true })
      for (const unit of view.values()) {
        unit.entries.forEach(({ item }, index) => this.store.remember(id, unit.sources[index], item))
      }
      this.store.save(id, state)
      this.store.event(id, 'triggered', { job: state.active.id, ...candidate.packet })
    })
    return this.#resume(id, state, ask)
  }

  #resume(id, state, ask) {
    if (!state.active || this.#running.has(id)) return this.#running.get(id)
    const active = state.active
    const writeLongTermMemory = active.writeLongTermMemory !== false
    const runAttempt = async () => {
      try {
        const run = active.snapshot ? reviewSnapshot : review
        const result = await run(active.snapshot ?? active.input, async (instructions, packet, stage, options) => {
          active.stage = stage
          this.store.save(id, state)
          const answer = await ask(active.model, instructions, packet, stage, {
            ...options, workspaceRoot: options?.lookup ? active.workspaceRoot : undefined,
          })
          addUsage(state.usage, answer.usage)
          this.store.event(id, 'stage_usage', { job: active.id, stage, usage: answer.usage, elapsedMs: answer.elapsedMs })
          return answer.text
        }, {
          pilotOnly: false, completeToolExchanges: true, trigger: active.packet, priorIndex: active.index ?? state.index, writeLongTermMemory,
          jobId: active.id, checkpoint: active.checkpoint, unified: active.unified,
          evidenceLookup: query => this.store.lookup(id, query, false),
          save: (update, event, data) => this.store.atomic(() => {
            Object.assign(active.checkpoint, update)
            if (writeLongTermMemory && update.analysis) state.index = update.analysis.index
            this.store.save(id, state)
            this.store.event(id, event, { job: active.id, ...data })
          }),
        })
        if (writeLongTermMemory && result?.index) state.index = result.index
        const units = active.snapshot ? result.units
          : (result?.units ?? []).map(unit => ({ ref: unit.ref, sources: unit.sources }))
        state.ready = { job: active.id, intent: active.intent, snapshot: Boolean(active.snapshot), units }
        state.active = null
        this.store.atomic(() => {
          this.store.save(id, state)
          this.store.event(id, 'completed', { job: active.id, selected: units.length })
        })
        return false
      } catch (error) {
        const retry = ephemeralError(error) && !active.checkpoint.repairing && (active.retries ?? 0) < 2
        if (retry) active.retries = (active.retries ?? 0) + 1
        this.store.event(id, retry ? 'attempt_failed' : 'failure', {
          job: active.id, stage: active.stage, issue: /^[a-z_0-9]+$/i.test(error.message) ? error.message : error.name,
        })
        if (!retry) state.active = null
        this.store.save(id, state)
        return retry
      }
    }
    const runUntilSettled = async () => {
      let interval = 1000
      while (await runAttempt()) {
        await delay(interval)
        interval = Math.min(interval * 2, 20_000)
      }
    }
    const running = runUntilSettled().finally(() => this.#running.delete(id))
    this.#running.set(id, running)
    return running
  }

  #measure(body, state, id, boundary) {
    const policy = this.store.policy(id)
    // Calibrated against Responses usage. The stock desktop's private pre-compaction estimate is not exposed.
    const raw = estimateRequest(body)
    return { raw, tokens: Math.ceil(raw * (state.foregroundEstimateScale ?? 1)), window: policy.windowTokens, reserved: 0,
      nativeThreshold: Math.ceil(policy.windowTokens * policy.pressurePercent / 100), boundary }
  }

  async prepare(route, body, identity, ask, signal) {
    if (!identity || !Array.isArray(body.input) || body.previous_response_id || body.conversation
      || body.input.some(item => !item || typeof item.type !== 'string') || !body.model) return null
    const id = identity.session
    const state = this.#state(id)
    const boundary = hash(normalized({ turn: identity.turn, route, model: body.model, input: body.input,
      instructions: body.instructions, tools: body.tools }))
    const native = isHostCompaction(route, body)
    const projected = workingView(body.input, { completeToolExchanges: true })
    const intent = currentIntent(projected)
    let visible = this.#filter(body, projected, state.archive)
    let measurement = this.#measure(visible.body, state, id, boundary)
    const policy = this.store.policy(id)
    const pick = () => {
      const source = reviewSource(projected, visible, policy)
      const trigger = this.#schedule(state, id).eligible(measurement, Boolean(source))
      if (native && state.schedule?.pressureBoundary !== boundary && !trigger.reasons.includes('native_pressure')) {
        trigger.reasons.unshift('native_pressure')
      }
      if (!trigger.reasons.length || !source) return null
      return { trigger, packet: { ...triggerPacket(measurement, trigger), measurement_source: 'gateway_estimate',
        pressure_source: native ? 'codex_compaction_request' : 'gateway_threshold' },
      ...source, intent, model: body.model }
    }
    if (state.active) this.#resume(id, state, ask)
    const candidate = pick()
    const pressure = candidate?.trigger.reasons[0] === 'native_pressure'
    if (pressure) {
      const begin = Date.now()
      const work = this.#running.get(id) ?? (!state.ready && this.#start(id, state, candidate, ask))
      if (work) await waitFor(work, signal)
      this.store.event(id, 'pressure_wait', { ms: Date.now() - begin, native })
    }

    let proposed = []
    const ready = state.ready
    if (ready && !state.active) {
      // Snapshot edits survive a new user turn only when their complete
      // original records still match. Legacy reviews still require the same goal.
      if (ready.snapshot || ready.intent === intent) {
        proposed = matchingUnits(projected, ready.units).map(({ indexed }) => indexed)
      }
      if (!proposed.length) {
        state.ready = null
        this.store.event(id, 'skipped', {
          job: ready.job, reason: !ready.snapshot && ready.intent !== intent ? 'goal_changed'
            : ready.units.length ? 'source_changed' : 'keep_all',
        })
        this.store.save(id, state)
      }
    }
    if (proposed.length) visible = this.#filter(body, projected, [...state.archive, ...proposed])
    const after = this.#measure(visible.body, state, id, boundary)
    if (pressure) this.store.event(id, 'pressure_remeasured', { before: measurement.tokens, after: after.tokens,
      threshold: after.nativeThreshold, nativeAlreadyRequested: native })
    return { id, state, boundary, native, body: visible.body, removed: visible.removed, proposed, ready,
      measurement, after, projected, ask, candidate, pressure, intent }
  }

  #filter(body, view, archive) {
    const matching = matchingUnits(view, archive)
    if (!matching.length) return { body, removed: [] }
    const removed = new Set(matching.flatMap(({ unit }) => unit.entries.map(entry => entry.position)))
    const input = body.input.filter((_, position) => !removed.has(position))
    return { body: { ...body, input }, removed: [...removed] }
  }

  accepted(context, usage) {
    if (!context) return
    const { id, state, boundary, native, measurement, after, projected, proposed, ready, ask, pressure } = context
    let next
    this.store.atomic(() => {
      if (!this.store.first(id, boundary)) return
      for (const unit of projected.values()) {
        unit.entries.forEach(({ item }, index) => this.store.remember(id, unit.sources[index], item))
      }
      const schedule = this.#schedule(state, id)
      const reportedTokens = Number(usage?.input_tokens)
      const actual = Number.isFinite(reportedTokens) && reportedTokens > 0 ? reportedTokens : null
      const counted = { ...after, tokens: actual ?? after.tokens }
      if (proposed.length) {
        const keys = new Set(state.archive.map(unit => normalized(unit.sources)))
        state.archive.push(...proposed.filter(unit => !keys.has(normalized(unit.sources))))
        if (state.ready?.job === ready.job) state.ready = null
        schedule.rearmAfterReduction(measurement, counted)
        this.store.event(id, 'applied', { job: ready.job, selected: proposed.length, removed: context.removed.length })
      }
      if (native) {
        state.beforeCompaction = measurement
        this.store.event(id, 'native_compaction', { boundary })
      } else {
        if (state.beforeCompaction) schedule.rearmAfterReduction(state.beforeCompaction, counted)
        state.beforeCompaction = null
        schedule.observe({ step: ++state.step, tokens: counted.tokens, window: counted.window })
      }
      if (actual !== null && after.raw > 0) {
        const ratio = Math.max(0.25, Math.min(4, actual / after.raw))
        state.foregroundEstimateScale = (state.foregroundEstimateScale ?? 1) * 0.75 + ratio * 0.25
      }
      state.schedule = schedule.snapshot()
      const source = reviewSource(projected, context, this.store.policy(id))
      const eligible = schedule.eligible(counted, Boolean(source))
      if (pressure || native) schedule.settlePressure(boundary)
      if (!pressure && !native && eligible.reasons.length && source) {
        next = { trigger: eligible, packet: { ...triggerPacket(counted, eligible),
          measurement_source: actual === null ? 'gateway_estimate' : 'response_input_usage',
          pressure_source: 'gateway_threshold' }, ...source, intent: context.intent, model: context.body.model }
        if (state.active || state.ready || this.#running.has(id)) {
          const pending = state.pending
          state.pending = { intent: next.intent, queuedAt: pending?.intent === next.intent ? pending.queuedAt : Date.now() }
          this.store.event(id, 'queued', { reasons: next.trigger.reasons })
          next = null
        }
      } else {
        state.pending = null
      }
      state.schedule = schedule.snapshot()
      this.store.event(id, 'sample', {
        estimatedTokens: after.tokens, nativeThreshold: after.nativeThreshold, window: after.window,
        actualTokens: actual, before: measurement.tokens,
        occupancy: counted.tokens / counted.window, exposure: state.schedule.exposure, compact: native,
      })
      this.store.save(id, state)
    })
    if (next) this.#start(id, state, next, ask)
  }

  rejected(context) {
    if (context?.proposed.length) this.store.event(context.id, 'forward_failed', { job: context.ready?.job })
  }
}

import { isTextMessage, pairedCalls, pairedOutputs } from './curator.mjs'
import { parseReviewOutput } from './vendor/dsh-context-curator/review.mjs'
import { snapshotProtocol, snapshotInstructions, validateSnapshot } from './vendor/dsh-context-curator/snapshot-protocol.mjs'

// Reasoning travels with its reply but is never sent to the reviewer or indexed.
// Be conservative when Responses does not expose an unambiguous tool boundary.
function splitSteps(entries) {
  const steps = [], seen = new Set()
  for (let i = 1; i < entries.length;) {
    const start = i
    while (entries[i]?.item.type === 'reasoning') i++
    const message = entries[i]?.item
    const assistant = message?.role === 'assistant' && isTextMessage(message)
    if (assistant) i++
    const pending = new Map()
    while (pairedCalls.has(entries[i]?.item.type)) {
      const { type, call_id: id } = entries[i++].item
      if (!id || typeof id !== 'string' || seen.has(id)) return null
      seen.add(id)
      pending.set(id, pairedCalls.get(type))
    }
    if (!assistant && !pending.size) return null
    while (pending.size) {
      const output = entries[i++]?.item
      if (!output || pending.get(output.call_id) !== output.type) return null
      pending.delete(output.call_id)
    }
    steps.push(entries.slice(start, i))
  }
  return steps
}

function textOnly(item) {
  if (item.type === 'reasoning') return true
  if (pairedCalls.has(item.type)) return true
  if (pairedOutputs.has(item.type)) return typeof item.output === 'string' ||
    (Array.isArray(item.output) && item.output.every(part => part.type === 'input_text' && typeof part.text === 'string'))
  return isTextMessage(item)
}

function preview(item, current) {
  if (!textOnly(item)) return '[protected non-text record]'
  const text = item.type === 'message' ? item.content.map(part => part.text).join('\n')
    : pairedCalls.has(item.type) ? JSON.stringify([item.name, item.arguments ?? item.input ?? item.action])
    : typeof item.output === 'string' ? item.output : item.output.map(part => part.text).join('\n')
  const limit = item.role === 'user' ? 12000 : current ? 480 : 120
  return text.length <= limit ? text : text.slice(0, limit * 2 / 3) + ' […] ' + text.slice(-limit / 3)
}

const cache = new WeakMap()
// Use the unfiltered request throughout. Dropping an earlier duplicate must
// never change the occurrence numbers of records that are still visible.
function scope(view) {
  if (cache.has(view)) return cache.get(view)
  const groups = [...view.values()]
  const units = [], exchanges = []
  let latest
  for (const group of groups) {
    const current = group === groups.at(-1)
    const entries = group.entries.map((entry, i) => ({ ...entry, key: group.sources[i], slot: i }))
    const owner = entries[0].key
    const make = (kind, records) => {
      const unit = { kind, owner, current, slot: records[0].slot, entries: records, sources: records.map(e => e.key),
        ref: 'view:' + records[0].position, protected: !records.every(e => textOnly(e.item)) }
      units.push(unit)
      return unit
    }
    const parts = splitSteps(entries)
    const steps = (parts ?? []).map(records => make('step', records))
    if (steps.length) latest = steps.at(-1)
    const whole = !current && steps.length ? make('exchange', entries) : null
    exchanges.push({ current, entries, steps, whole })
  }
  if (latest) latest.protected = true
  for (const { whole, steps } of exchanges) if (whole && steps.includes(latest)) whole.protected = true
  const result = { exchanges, units }
  cache.set(view, result)
  return result
}

export function hasSnapshotMaterial(view, removed) {
  const hidden = new Set(removed)
  const { exchanges, units } = scope(view)
  const instruction = exchanges.at(-1)?.entries[0].item
  return Boolean(instruction && isTextMessage(instruction) &&
    units.some(unit => !unit.protected && !hidden.has(unit.entries[0].position)))
}

export function snapshotMatches(view, targets) {
  const identity = t => JSON.stringify([t.kind, t.owner, t.slot, t.sources])
  const candidates = new Map(targets.map(t => [identity(t), t]))
  return scope(view).units.flatMap(unit => {
    if (unit.protected) return []
    const indexed = candidates.get(identity(unit))
    return indexed ? [{ unit, indexed }] : []
  })
}

// Durable state contains bounded previews and content identities. The
// originals are stored separately in the session's SQLite evidence table.
export function captureSnapshot(view, removed, trigger, index, writeLongTermMemory = true) {
  const hidden = new Set(removed)
  const records = [], exchanges = [], evidence = [], units = []
  const labels = {}, assignments = {}, steps = {}, protectedRefs = []
  const visible = e => !hidden.has(e.position) && e.item.type !== 'reasoning'
  const alias = e => 'source:' + e.position
  function add(unit) {
    const { kind, owner, sources, ref, current } = unit
    const entries = unit.entries.filter(visible)
    const keys = entries.map(e => e.key)
    if (unit.protected) protectedRefs.push(ref)
    if (kind === 'step') steps[ref] = entries.map(alias)
    evidence.push([ref, keys])
    units.push([ref, { ref, current, protected: unit.protected, sources: keys,
      seqs: entries.map(e => e.position), binding: { ref, owner, kind, slot: unit.slot, sources } }])
    return ref
  }
  for (const { current, entries, steps: parts, whole } of scope(view).exchanges) {
    if (hidden.has(entries[0].position)) continue
    for (const e of entries.filter(visible)) {
      const ref = alias(e)
      records.push([ref, e.item.role ?? (pairedOutputs.has(e.item.type) ? 'tool' : 'assistant'), preview(e.item, current)])
      evidence.push([ref, [e.key]])
      if (!writeLongTermMemory) continue
      const ids = index.associations[e.key]
      if (!ids?.length) continue
      assignments[ref] = ids
      for (const id of ids) {
        const exp = index.experiences[id]
        if (exp) labels[id] = { name: exp.object, theme: exp.theme_ref, theme_name: index.themes[exp.theme_ref]?.name }
      }
    }
    exchanges.push({ instruction: alias(entries[0]), current,
      steps: parts.filter(part => !hidden.has(part.entries[0].position)).map(add),
      ...(whole && { whole_exchange: add(whole) }) })
  }
  return { units, evidence, packet: { guards: { review_trigger: trigger }, records, exchanges, steps,
    protected: protectedRefs, ...(writeLongTermMemory && { labels, assignments }), pending_user_messages: [] } }
}

export async function reviewSnapshot(snapshot, ask, { priorIndex, jobId, checkpoint, evidenceLookup, save, writeLongTermMemory = true }) {
  if (checkpoint.repairing) throw new Error('interrupted_repair')
  const { units, evidence, packet } = snapshot
  const view = new Map(units), refs = new Map(evidence)
  const protocol = snapshotProtocol(packet, writeLongTermMemory)
  const snapshotRules = snapshotInstructions(writeLongTermMemory)
  const job = { id: jobId, writeLongTermMemory, evidence, exchanges: packet.exchanges, records: [] }
  const lookup = ({ ref, query, offset, source_offset }) => {
    const keys = refs.get(protocol.fromStep.get(ref) ?? ref)
    if (keys) return keys.slice(0, 12).flatMap(key => evidenceLookup({ ref: key, offset }))
    if (ref?.startsWith('source:') && !priorIndex.associations[ref]) return []
    return evidenceLookup({ ref, query, offset, source_offset })
  }
  const validate = value => validateSnapshot(value, job, priorIndex, view, (why, field) => {
    throw new Error(why + ' at ' + field)
  })
  const parse = raw => {
    const parsed = parseReviewOutput(raw, true, writeLongTermMemory)
    if (parsed.problem) throw new Error(parsed.problem)
    return { raw: parsed.value, checked: validate(protocol.decode(parsed.value)) }
  }
  const answer = await ask(snapshotRules, protocol.packet, 'snapshot', { lookup })
  let result
  try {
    result = parse(answer)
  } catch (error) {
    save({ repairing: 'snapshot' }, 'repair', { stage: 'snapshot' })
    result = parse(await ask(snapshotRules + '\nCorrect the invalid structure. Return JSON only.',
      { ...protocol.packet, validation_error: error.message }, 'snapshot_repair'))
  }
  const patch = !checkpoint.repairing && protocol.repair(result.raw, result.checked)
  if (patch) {
    save({ repairing: 'groups' }, 'repair', { stage: 'groups' })
    try {
      const fixed = patch.apply(parseReviewOutput(await ask(patch.prompt, {}, 'group_repair'), false).value)
      if (fixed) result.checked = validate(fixed)
    } catch {
      // Keep the validated index and reject edits in any unclosed group.
    }
  }
  return { index: result.checked.index, units: result.checked.selected.map(unit => unit.binding) }
}

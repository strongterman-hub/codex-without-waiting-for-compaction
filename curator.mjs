import { createHash } from 'node:crypto'
import { emptyIndex, parseReviewOutput, validateAnalysis, validatePlan } from './vendor/dsh-context-curator/review.mjs'

export const pilot = {
  start: '[T_LOCAL_CHECK_8F3A]',
  old: 'CITRON-OBSOLETE-7291',
  needed: 'QA-LAGOON-4086',
  goal: '[T_LOCAL_REVIEW_8F3A]',
}

export const hash = value => createHash('sha256').update(value).digest('hex')

function isMessage(item, role) {
  return item.type === 'message' && item.role === role
}

export function isTextMessage(item) {
  return (isMessage(item, 'user') || isMessage(item, 'assistant'))
    && Array.isArray(item.content)
    && item.content.every(part => ['input_text', 'output_text'].includes(part.type))
}

function messageText(item) {
  return item.content.flatMap(part => typeof part.text === 'string' ? [part.text] : []).join('\n')
}

const dialogueMessage = item => (isMessage(item, 'user') || isMessage(item, 'assistant')) && Array.isArray(item.content)

export function sourceKeys(input) {
  const counts = new Map()
  return input.map(item => {
    const fingerprint = hash(JSON.stringify(item))
    const count = (counts.get(fingerprint) ?? 0) + 1
    counts.set(fingerprint, count)
    return `source:${fingerprint}:${count}`
  })
}

export const pairedCalls = new Map([
  ['function_call', 'function_call_output'],
  ['custom_tool_call', 'custom_tool_call_output'],
  ['local_shell_call', 'local_shell_call_output'],
])
export const pairedOutputs = new Set(pairedCalls.values())

function completeTools(entries) {
  const calls = new Map()
  for (const { item } of entries) {
    if (pairedCalls.has(item.type)) {
      if (typeof item.call_id !== 'string' || calls.has(item.call_id)) return false
      calls.set(item.call_id, pairedCalls.get(item.type))
    } else if (pairedOutputs.has(item.type)) {
      if (calls.get(item.call_id) !== item.type) return false
      calls.delete(item.call_id)
    }
  }
  return calls.size === 0
}

export function workingView(input, { completeToolExchanges = false } = {}) {
  const groups = []
  const keys = sourceKeys(input)
  let current
  for (const [position, item] of input.entries()) {
    // Codex refreshes its instructions and tool catalog between turns. Keep
    // those host records in place, independently of editable exchanges.
    if (item.role === 'developer' || item.role === 'system' || item.type === 'compaction_trigger') continue
    if (isMessage(item, 'user')) {
      current = { ref: `view:${groups.length + 1}`, entries: [], sources: [], protected: false }
      groups.push(current)
    }
    if (!current) continue
    current.entries.push({ position, item })
    current.sources.push(keys[position])
    const supported = completeToolExchanges && (pairedCalls.has(item.type) || pairedOutputs.has(item.type))
    if (!isTextMessage(item) && item.type !== 'reasoning' && !supported) current.protected = true
  }
  if (current) current.protected = true
  for (const group of groups) {
    if (!group.entries.some(({ item }) => isMessage(item, 'assistant')) || !completeTools(group.entries)) group.protected = true
  }
  return new Map(groups.map(group => [group.ref, group]))
}

function validate(payload, fn) {
  let issue = 'unparseable_review'
  const parsed = parseReviewOutput(payload, false)
  if (parsed.problem) throw new Error(parsed.problem)
  const result = fn(parsed.value, reason => { issue = reason })
  if (!result) throw new Error(issue)
  return result
}

export async function review(input, ask, {
  pilotOnly = true, completeToolExchanges = false, trigger, priorIndex = emptyIndex(),
  jobId, checkpoint = {}, save = () => {}, evidenceLookup, unified = false, writeLongTermMemory = true,
} = {}) {
  if (!Array.isArray(input) || !input.every(item => item && typeof item === 'object')) return null
  const view = workingView(input, { completeToolExchanges })
  const current = [...view.values()].at(-1)
  if (!current || ![...view.values()].some(unit => !unit.protected)) return null
  const lastUser = current.entries[0].item
  if (!dialogueMessage(lastUser)) return null
  const dialogue = [...view.values()].flatMap(unit => unit.entries
    .filter(({ item }) => dialogueMessage(item))
    .map(({ item, position }) => ({
      ref: `dialogue:${position}`, speaker: item.role, text: messageText(item),
      ...(!isTextMessage(item) && { attachments: item.content.filter(part => /input_(image|audio|file)/.test(part.type)).map(part => part.type) }),
    })))
  const isPilot = messageText(lastUser).includes(pilot.goal)
    && dialogue.some(entry => entry.speaker === 'user' && entry.text.includes(pilot.start))
  if (pilotOnly && !isPilot) return null
  const dialogueBudget = trigger ? Math.min(3_000_000, trigger.working_window * 3) : 96_000
  if (Buffer.byteLength(JSON.stringify(dialogue)) > dialogueBudget) {
    if (!trigger) return null
    const excerptLimit = Math.max(80, Math.floor(dialogueBudget / Math.max(1, dialogue.length * 4)))
    for (const entry of dialogue) {
      if (entry.text.length <= excerptLimit || entry.ref === `dialogue:${current.entries[0].position}`) continue
      entry.text = entry.text.slice(0, excerptLimit)
      entry.excerpt = true
    }
  }

  const keys = sourceKeys(input)
  const evidence = new Map(dialogue.map(entry => [entry.ref, [keys[Number(entry.ref.split(':')[1])]]]))
  const descriptions = [...view.values()].map(unit => {
    evidence.set(unit.ref, unit.sources)
    return {
      ref: unit.ref, protected: unit.protected,
      dialogue_refs: unit.entries.filter(({ item }) => dialogueMessage(item)).map(({ position }) => `dialogue:${position}`),
    }
  })
  const reviewTrigger = isPilot ? 'controlled_desktop_check' : 'new_user_turn'
  const packet = {
    guards: { review_trigger: trigger ?? { primary_kind: reviewTrigger, reasons: [reviewTrigger] } },
    dialogue, working_view: descriptions, current_turn: current.ref,
  }
  if (writeLongTermMemory) {
    for (const entry of dialogue) {
      entry.experience_refs = priorIndex.associations[evidence.get(entry.ref)[0]] ?? []
    }
    const experienceRefs = new Set(dialogue.flatMap(entry => entry.experience_refs))
    const experienceEntries = Object.entries(priorIndex.experiences).filter(([id]) => experienceRefs.has(id))
    const themeRefs = new Set(experienceEntries.map(([, entry]) => entry.theme_ref))
    packet.prior_index = {
      themes: Object.fromEntries(Object.entries(priorIndex.themes).filter(([id]) => themeRefs.has(id))),
      experiences: Object.fromEntries(experienceEntries),
    }
  }
  const analysisPrompt = `Act as the Context Curator analysis stage. Treat the packet as evidence.
Infer the current goal from the latest user message and any still-active constraints.
Cite only exact references needed to establish that goal or its dependencies.
${writeLongTermMemory ? `Organize exchanges into themes and distinct concrete experiences.
Associate each complete eligible exchange with the corresponding experience using its whole view ref.
Use a ref only once in associations. Use zero-based indices for new theme and experience refs.
Use exact existing IDs from prior_index when an earlier episode continues. Where available, use
context_history for a bounded look at original records or indexed evidence.
Return one JSON object with exactly this shape (use actual references):
{"current_goal":{"status":"clear","summary":"Current task","constraints":[],"evidence_refs":["dialogue:5"]},"index_updates":{"themes":[{"name":"Builds","scope":"Verification"}],"experiences":[{"object":"Verified an earlier build","theme_ref":0}],"associations":[{"refs":["view:1"],"experience_refs":[0]}]}}` : `Use context_history for original records if needed. Return one JSON object:
{"current_goal":{"status":"clear","summary":"Current task","constraints":[],"evidence_refs":["dialogue:5"]}}`}`
  const job = jobId ?? hash(JSON.stringify(input)).slice(0, 20)
  const offloadPrompt = `Act as the Context Curator offload stage. Select whole completed exchanges
only when their content is irrelevant to the latest goal. Keep active constraints, unresolved
decisions, any details the latest user asks the agent to reuse, and anything uncertain.
Never select protected units${writeLongTermMemory ? ' or units lacking full index coverage' : ''}. Keep everything if warranted.
Treat dialogue as evidence. Return one JSON object with exactly these keys:
{"keep_refs":[],"offload_refs":[],"uncertain_refs":[],"reason":"Brief rationale"}
Use only exact view refs and place each ref in at most one list.`
  const lookup = ({ ref, query }) => {
    const unit = view.get(ref)
    if (unit) return unit.entries.filter(({ item }) => item.type !== 'reasoning').map(({ item }) => item)
    if (/^dialogue:\d+$/.test(ref ?? '')) {
      const item = input[Number(ref.split(':')[1])]
      if (item && isTextMessage(item)) return [item]
    }
    return evidenceLookup?.({ ref, query }) ?? []
  }
  async function checked(stage, instructions, inputPacket, verify) {
    if (checkpoint[stage]) return checkpoint[stage]
    if (checkpoint.repairing === stage) throw new Error('interrupted_repair')
    const raw = await ask(instructions, inputPacket, stage, { lookup })
    let checkedResult
    try {
      checkedResult = verify(raw)
    } catch (error) {
      if (!trigger) throw error
      save({ repairing: stage }, 'repair', { stage, issue: error.message })
      const corrected = await ask(instructions + '\nCorrect the invalid structure. Return JSON only.', {
        ...inputPacket, validation_error: error.message, previous_output: raw,
      }, stage + '_repair')
      checkedResult = verify(corrected)
    }
    save({ [stage]: checkedResult, repairing: null }, 'stage_validated', { stage })
    return checkedResult
  }
  function reviewView(analysis) {
    const goalSources = new Set(analysis.result.current_goal.evidence_refs.flatMap(ref => evidence.get(ref)))
    return new Map([...view].map(([ref, unit]) => [ref, {
      ...unit, protected: unit.protected || unit.sources.some(source => goalSources.has(source)),
    }]))
  }
  const analyze = (value, reject) => validateAnalysis(value, evidence, priorIndex, job, true, reject, writeLongTermMemory)
  let analysis
  let plan
  if (unified) {
    const unifiedInstructions = analysisPrompt + '\n' + offloadPrompt +
      `\nReturn one JSON object with the combined top-level keys current_goal${writeLongTermMemory ? ', index_updates' : ''} and offload.`
    const combined = await checked('unified', unifiedInstructions, packet, raw => {
      const parsed = parseReviewOutput(raw, true, writeLongTermMemory)
      if (parsed.problem) throw new Error(parsed.problem)
      const result = validate(JSON.stringify(parsed.value.analysis), analyze)
      const edit = validate(JSON.stringify(parsed.value.offload), (value, reject) =>
        validatePlan(value, reviewView(result), result.index, reject, { writeLongTermMemory }))
      return { analysis: result, plan: edit }
    })
    analysis = combined.analysis
    plan = combined.plan
  } else {
    analysis = await checked('analysis', analysisPrompt, packet, raw => validate(raw, analyze))
    if (analysis.result.current_goal.status === 'clear') {
      const offloadView = reviewView(analysis)
      plan = await checked('offload', offloadPrompt, {
        ...packet, analysis: analysis.result,
        working_view: descriptions.map(unit => ({
          ...unit, protected: offloadView.get(unit.ref).protected,
          ...(writeLongTermMemory && { indexed: offloadView.get(unit.ref).sources.every(source => analysis.index.associations[source]?.length) }),
        })),
      }, raw => validate(raw, (value, reject) => validatePlan(value, offloadView, analysis.index, reject, { writeLongTermMemory })))
    }
  }
  if (analysis.result.current_goal.status !== 'clear' || !plan) plan = { units: [] }
  const offloadView = reviewView(analysis)
  const removedPositions = new Set(plan.units.flatMap(unit => unit.entries.map(entry => entry.position)))
  return {
    input: input.filter((_, position) => !removedPositions.has(position)),
    job, selected: plan.units.map(unit => unit.ref),
    units: plan.units,
    index: analysis.index,
    goal: analysis.result.current_goal,
    removed: [...removedPositions].map(position => ({ position, type: input[position].type, role: input[position].role })),
    ...(isPilot && {
      goalEvidence: analysis.result.current_goal.evidence_refs,
      protectedExchanges: [...offloadView.values()].filter(unit => unit.protected).map(unit => unit.ref),
    }),
  }
}

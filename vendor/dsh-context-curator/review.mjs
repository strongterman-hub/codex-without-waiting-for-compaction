import { createHash } from 'node:crypto'

const defaultExposureThreshold = 7.2
const defaultCapacityTriggerPercent = 30
const capacityWatermarkStep = 10
const minCapacityTriggerPercent = 1
const maxCapacityTriggerPercent = 99

function validateExposureThreshold(value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError('The Context Curator exposure threshold must be positive and finite')
  }
  return value
}

function validateCapacityTriggerPercent(value) {
  if (!Number.isInteger(value) || value < minCapacityTriggerPercent || value > maxCapacityTriggerPercent) {
    throw new RangeError(`The Context Curator capacity trigger must be an integer from ${minCapacityTriggerPercent} to ${maxCapacityTriggerPercent}`)
  }
  return value
}

function capacityWatermarks(triggerPercent) {
  const marks = []
  for (let mark = triggerPercent; mark <= 100; mark += capacityWatermarkStep) marks.push(mark)
  return marks
}

/** Schedule reviews from adopted native requests. State belongs to one session. */
export class ReviewSchedule {
  #lastStep = -1
  #consumed = new Set()
  #exposure = 0
  #roundingError = 0
  #interactions = 0
  #highEpisodeReviewed = false
  #pressureBoundary
  #exposureThreshold
  #capacityTriggerPercent

  constructor(saved, exposureThreshold = defaultExposureThreshold, capacityTriggerPercent = defaultCapacityTriggerPercent) {
    this.setPolicy(exposureThreshold, capacityTriggerPercent)
    if (!saved) return
    this.#lastStep = saved.lastStep
    this.#consumed = new Set(saved.consumed)
    this.#exposure = saved.exposure
    this.#roundingError = saved.roundingError
    this.#interactions = saved.interactions
    this.#highEpisodeReviewed = saved.highEpisodeReviewed
    this.#pressureBoundary = saved.pressureBoundary
  }

  /** Update live trigger policy without discarding the adopted-request baseline. */
  setPolicy(exposureThreshold, capacityTriggerPercent) {
    const nextCapacity = validateCapacityTriggerPercent(capacityTriggerPercent)
    if (nextCapacity !== this.#capacityTriggerPercent) this.#highEpisodeReviewed = false
    this.#exposureThreshold = validateExposureThreshold(exposureThreshold)
    this.#capacityTriggerPercent = nextCapacity
  }

  snapshot() {
    return {
      lastStep: this.#lastStep, consumed: [...this.#consumed], exposure: this.#exposure,
      roundingError: this.#roundingError, interactions: this.#interactions,
      highEpisodeReviewed: this.#highEpisodeReviewed, pressureBoundary: this.#pressureBoundary,
    }
  }

  observe({ step, tokens, window }) {
    if (step <= this.#lastStep) return
    if (tokens * 100 < window * this.#capacityTriggerPercent) {
      this.#consumed.clear()
      this.#highEpisodeReviewed = false
    }
    this.#lastStep = step
    const increment = tokens / window - this.#roundingError
    const accumulated = this.#exposure + increment
    this.#roundingError = (accumulated - this.#exposure) - increment
    this.#exposure = accumulated
    this.#interactions += 1
  }

  rearmAfterReduction(before, after) {
    if (before.window !== after.window) return
    for (const mark of this.#consumed) {
      if (before.tokens * 100 >= before.window * mark && after.tokens * 100 < after.window * mark) {
        this.#consumed.delete(mark)
      }
    }
  }

  recheckQueuedExposure({ exposure, interactions }, occupancy) {
    // Fold the queued interactions into the adopted occupancy and keep later observations at their measured values.
    const revised = Math.min(exposure, interactions * occupancy)
    this.#exposure = Math.max(0, this.#exposure - exposure) + revised
    this.#roundingError = 0
    return revised
  }

  eligible({ tokens, window, nativeThreshold, boundary }, hasMaterial) {
    const occupancy = tokens / window
    const crossed = capacityWatermarks(this.#capacityTriggerPercent).filter(mark => {
      const threshold = Math.ceil(window * mark / 100)
      return !this.#consumed.has(mark) && threshold < nativeThreshold && threshold <= tokens
    })
    const reasons = []
    if (tokens >= nativeThreshold && boundary !== this.#pressureBoundary) reasons.push('native_pressure')
    if (crossed.length > 0) reasons.push('capacity')
    const highOccupancy = occupancy * 100 >= this.#capacityTriggerPercent
    if (this.#exposure >= this.#exposureThreshold && (highOccupancy ? !this.#highEpisodeReviewed : hasMaterial)) {
      reasons.push('interaction_exposure')
    }
    return {
      reasons, occupancy, watermarks: crossed, exposure: this.#exposure, exposureThreshold: this.#exposureThreshold,
      capacityTriggerPercent: this.#capacityTriggerPercent, interactions: this.#interactions, boundary,
    }
  }

  admit(trigger) {
    for (const mark of trigger.watermarks) this.#consumed.add(mark)
    if (trigger.occupancy * 100 >= this.#capacityTriggerPercent && trigger.reasons.includes('interaction_exposure')) {
      this.#highEpisodeReviewed = true
    }
    if (trigger.reasons.includes('native_pressure')) this.#pressureBoundary = trigger.boundary
    this.#exposure = 0
    this.#roundingError = 0
    this.#interactions = 0
  }

  settlePressure(boundary) { this.#pressureBoundary = boundary }
}

export function triggerPacket(measurement, trigger) {
  return {
    primary_kind: trigger.reasons[0], reasons: trigger.reasons, crossed_watermarks: trigger.watermarks,
    capacity_trigger_percent: trigger.capacityTriggerPercent,
    estimated_input_tokens: measurement.tokens, working_window: measurement.window,
    reserved_completion_tokens: measurement.reserved, native_threshold_tokens: measurement.nativeThreshold,
    occupancy: trigger.occupancy,
    ...(trigger.reasons.includes('interaction_exposure') ? {
      interaction_count: trigger.interactions, accumulated_exposure: trigger.exposure,
      exposure_threshold: trigger.exposureThreshold,
    } : {}),
  }
}
export const emptyIndex = () => ({ themes: {}, experiences: {}, associations: {} })

export function indexedExperiences(sources, index) {
  return [...new Set(sources.flatMap(source => index.associations[source] ?? []))]
    .filter(ref => Object.hasOwn(index.experiences, ref))
}

export function indexingCandidates(view, dialogueRefs, index) {
  const candidates = []
  for (const unit of view.values()) {
    if (unit.protected) continue
    const dialogueSources = unit.sources.filter(source => dialogueRefs.has(source))
    const missingSources = unit.sources.filter(source => !index.associations[source]?.length)
    if (!dialogueSources.length || !missingSources.length) continue
    const missing = missingSources.filter(source => dialogueRefs.has(source))
    candidates.push({
      ref: unit.ref, dialogue_count: dialogueSources.length, unindexed_dialogue_count: missing.length,
      unindexed_dialogue_refs: missing.slice(0, 8).map(source => dialogueRefs.get(source)),
      experience_refs: indexedExperiences(dialogueSources, index).slice(0, 4),
      ...(!missing.length && {
        unindexed_source_count: missingSources.length,
        unindexed_source_refs: missingSources.slice(0, 8),
      }),
    })
  }
  // A bounded sample covers older and newer material without inferring a task boundary.
  const units = candidates.length <= 64 ? candidates : [...candidates.slice(0, 32), ...candidates.slice(-32)]
  return { total: candidates.length, units }
}

/** Attach committed labels to the dialogue captured for this review. */
export function analysisInput(dialogue, evidence, index, rawGoalRef) {
  const visibleExperienceRefs = new Set()
  const annotated = dialogue.map(entry => {
    const experienceRefs = indexedExperiences(evidence.get(entry.ref) ?? [], index)
    for (const ref of experienceRefs) visibleExperienceRefs.add(ref)
    if (experienceRefs.length && rawGoalRef && entry.ref !== rawGoalRef) {
      return { ref: entry.ref, speaker: entry.speaker, experience_refs: experienceRefs }
    }
    return experienceRefs.length ? { ...entry, experience_refs: experienceRefs } : entry
  })

  const experiences = [...visibleExperienceRefs].map(ref => {
    const experience = index.experiences[ref]
    return { ref, object: experience.object.slice(0, 240), theme_ref: experience.theme_ref }
  })
  const themeRefs = new Set(experiences.map(experience => experience.theme_ref).filter(ref => Object.hasOwn(index.themes, ref)))
  const themes = [...themeRefs].map(ref => {
    const theme = index.themes[ref]
    return { ref, name: theme.name.slice(0, 120), scope: theme.scope.slice(0, 160) }
  })
  return { dialogue: annotated, prior_index: { themes, experiences } }
}

function shape(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
}

const text = value => typeof value === 'string' && value.trim().length > 0
const strings = value => Array.isArray(value) && value.every(text)
const local = (value, kind) => text(value) && new RegExp(`^local:${kind}:[a-zA-Z0-9_-]+$`).test(value)
const durable = (kind, job, ref) => `${kind}:${createHash('sha256').update(`${job}:${ref}`).digest('hex').slice(0, 24)}`

export function parseReviewOutput(answer, unified, writeLongTermMemory = true) {
  const fenced = answer.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  const json = (fenced?.[1] ?? answer).trim()
  let value
  try {
    value = JSON.parse(json)
  } catch (error) {
    const offset = / at position (\d+) \(line \d+ column \d+\)$/.exec(error.message)?.[1]
    const truncated = error.message === 'Unexpected end of JSON input' || offset === String(json.length)
    return { problem: 'invalid_json', jsonError: truncated ? 'unexpected_end' : 'invalid_syntax' }
  }
  if (!unified) return { value }
  if (shape(value, ['analysis', 'offload'])) return { value }
  if (!writeLongTermMemory && shape(value, ['current_goal', 'offload'])) {
    return { value: { analysis: { current_goal: value.current_goal }, offload: value.offload }, normalized: true }
  }
  if (shape(value, ['current_goal', 'index_updates', 'offload'])) {
    const { current_goal, index_updates, offload } = value
    return { value: { analysis: { current_goal, index_updates }, offload }, normalized: true }
  }
  return { value, problem: 'invalid_review_shape', path: '$' }
}

export function validateAnalysis(value, evidence, priorIndex, jobId, pluginIds = false, onReject = () => {}, writeLongTermMemory = true) {
  function reject(problem, path) { onReject(problem, path); return null }
  if (!shape(value, ['current_goal', 'index_updates']) && (writeLongTermMemory || !shape(value, ['current_goal']))) {
    return reject('invalid_analysis_shape', '$')
  }
  const goal = value.current_goal
  const delta = value.index_updates
  if (!shape(goal, ['status', 'summary', 'constraints', 'evidence_refs'])) {
    return reject('invalid_goal_shape', 'current_goal')
  }
  if (!['clear', 'uncertain'].includes(goal.status)) return reject('invalid_goal_status', 'current_goal.status')
  if (!text(goal.summary)) return reject('invalid_goal_summary', 'current_goal.summary')
  if (!strings(goal.constraints)) return reject('invalid_goal_constraints', 'current_goal.constraints')
  if (!strings(goal.evidence_refs) || (goal.status === 'clear' && goal.evidence_refs.length === 0)) {
    return reject('invalid_evidence_refs', 'current_goal.evidence_refs')
  }
  const unknownGoalRef = goal.evidence_refs.findIndex(ref => !evidence.has(ref))
  if (unknownGoalRef !== -1) return reject('unknown_evidence_ref', `current_goal.evidence_refs[${unknownGoalRef}]`)
  // Only the host can enable writes. Ignore unsolicited model updates in read-only mode.
  if (!writeLongTermMemory) return { result: { current_goal: goal }, index: priorIndex }
  if (!shape(delta, ['themes', 'experiences', 'associations'])) {
    return reject('invalid_index_updates_shape', 'index_updates')
  }
  for (const field of Object.keys(delta)) {
    if (!Array.isArray(delta[field])) return reject('invalid_index_updates_array', `index_updates.${field}`)
  }

  const index = structuredClone(priorIndex)
  const themeIds = new Map(Object.keys(index.themes).map(id => [id, id]))
  const experienceIds = new Map(Object.keys(index.experiences).map(id => [id, id]))
  const newThemes = new Set()
  const newExperiences = new Set()
  const themeFields = pluginIds ? ['name', 'scope'] : ['ref', 'name', 'scope']
  const experienceFields = pluginIds ? ['object', 'theme_ref'] : ['ref', 'object', 'theme_ref']
  for (const [slot, theme] of delta.themes.entries()) {
    const path = `index_updates.themes[${slot}]`
    if (!shape(theme, themeFields) || !text(theme.name) || !text(theme.scope)) return reject('invalid_theme', path)
    const ref = pluginIds ? slot : theme.ref
    if ((!pluginIds && !local(ref, 'theme')) || themeIds.has(ref)) return reject('invalid_theme_id', `${path}.ref`)
    const id = durable('theme', jobId, ref)
    themeIds.set(ref, id)
    newThemes.add(id)
    index.themes[id] = { name: theme.name, scope: theme.scope }
  }
  for (const [slot, experience] of delta.experiences.entries()) {
    const path = `index_updates.experiences[${slot}]`
    if (!shape(experience, experienceFields) || !text(experience.object)) return reject('invalid_experience', path)
    if (experience.theme_ref !== null && !themeIds.has(experience.theme_ref)) {
      return reject('unknown_theme_ref', `${path}.theme_ref`)
    }
    const ref = pluginIds ? slot : experience.ref
    if ((!pluginIds && !local(ref, 'experience')) || experienceIds.has(ref)) {
      return reject('invalid_experience_id', `${path}.ref`)
    }
    const id = durable('experience', jobId, ref)
    const theme = themeIds.get(experience.theme_ref) ?? null
    experienceIds.set(ref, id)
    newExperiences.add(id)
    newThemes.delete(theme)
    index.experiences[id] = { object: experience.object, theme_ref: theme }
  }
  const assigned = new Set()
  for (const [slot, association] of delta.associations.entries()) {
    const path = `index_updates.associations[${slot}]`
    if (!shape(association, ['refs', 'experience_refs']) || !strings(association.refs) || association.refs.length === 0
      || !Array.isArray(association.experience_refs)) return reject('invalid_association', path)
    const unknownExperience = association.experience_refs.findIndex(ref => !experienceIds.has(ref))
    if (unknownExperience !== -1) return reject('unknown_experience_ref', `${path}.experience_refs[${unknownExperience}]`)
    const ids = association.experience_refs.map(ref => experienceIds.get(ref))
    for (const [position, ref] of association.refs.entries()) {
      const sources = evidence.get(ref)
      if (!sources?.length) return reject('unknown_evidence_ref', `${path}.refs[${position}]`)
      for (const source of sources) {
        if (assigned.has(source)) return reject('duplicate_source_assignment', `${path}.refs[${position}]`)
        assigned.add(source)
        if (ids.length) index.associations[source] = [...new Set([...(index.associations[source] ?? []), ...ids])]
      }
    }
    for (const id of ids) newExperiences.delete(id)
  }
  if (newThemes.size) return reject('unreferenced_new_theme', 'index_updates.themes')
  if (newExperiences.size) return reject('unreferenced_new_experience', 'index_updates.experiences')
  return { result: value, index }
}

export function validatePlanShape(value, reject, path = '$') {
  if (!shape(value, ['keep_refs', 'offload_refs', 'uncertain_refs', 'reason'])) {
    return reject('invalid_plan_shape', path)
  }
  const prefix = path === '$' ? '' : path + '.'
  for (const field of ['keep_refs', 'offload_refs', 'uncertain_refs']) {
    if (!strings(value[field])) return reject('invalid_plan_shape', prefix + field)
  }
  if (!text(value.reason)) return reject('invalid_plan_shape', prefix + 'reason')
  return true
}

export function validatePlan(value, view, index, onReject = () => {}, { retain, protectedUnit, writeLongTermMemory = true } = {}) {
  function reject(reason, path) { onReject(reason, path); return null }
  if (!validatePlanShape(value, reject)) return null
  if (retain) {
    const keep = new Set([...value.keep_refs, ...value.uncertain_refs])
    const units = []
    for (const ref of new Set(value.offload_refs)) {
      const unit = view.get(ref)
      if (!unit) retain(ref, 'unknown_view_reference')
      else if (keep.has(ref)) retain(ref, 'conflicting_view_references')
      else if (unit.protected || protectedUnit?.(unit)) retain(ref, 'protected_view_target')
      else if (writeLongTermMemory && unit.sources.some(source => !indexedExperiences([source], index).length)) retain(ref, 'unindexed_view_target')
      else units.push(unit)
    }
    return { units, reason: value.reason }
  }
  const references = [...value.keep_refs, ...value.offload_refs, ...value.uncertain_refs]
  if (new Set(references).size !== references.length) return reject('conflicting_view_references')
  if (references.some(ref => !view.has(ref))) return reject('unknown_view_reference')
  const units = value.offload_refs.map(ref => view.get(ref))
  if (units.some(unit => unit.protected)) return reject('protected_view_target')
  if (writeLongTermMemory && units.some(unit => unit.sources.some(source => !index.associations[source]?.length))) return reject('unindexed_view_target')
  return { units, reason: value.reason }
}

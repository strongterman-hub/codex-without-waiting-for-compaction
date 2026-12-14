import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createPipeServer } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { hash, pilot, review } from './curator.mjs'
import { CuratorRuntime, CuratorStore, requestIdentity } from './runtime.mjs'
import { servePanel } from './panel.mjs'
import { readEvidence } from './workspace.mjs'
import { ThreadDirectory } from './thread-directory.mjs'
import { ModelCatalog } from './model-catalog.mjs'

const destination = 'https://chatgpt.com/backend-api/codex'
const maxPanelRequestBytes = 24 * 1024 * 1024
const maxModelRequestBytes = 128 * 1024 * 1024
const auditPath = new URL('./request-evidence.jsonl', import.meta.url)
const headersToForward = [
  'authorization', 'chatgpt-account-id', 'openai-beta', 'originator',
  'user-agent', 'x-codex-turn-metadata', 'x-codex-turn-state', 'session_id',
  'x-client-request-id', 'x-codex-installation-id', 'x-codex-client-version',
]
const routePattern = /^\/(full\/)?(?:backend-api\/codex\/|v1\/)?(responses(?:\/compact)?|models)$/
const reviews = new Map()
const modelCatalog = new ModelCatalog(sendUpstream)

function upstreamHeaders(request) {
  const headers = new Headers({ 'accept-encoding': 'identity' })
  for (const key of headersToForward) {
    const value = request.headers[key]
    if (typeof value === 'string') headers.set(key, value)
  }
  return headers
}

async function openRequestBodyPipe(body) {
  // Each curl config line has a size limit. A one-shot Windows pipe keeps the raw JSON in memory.
  const address = '\\\\.\\pipe\\codex-curator-body-' + randomUUID()
  const server = createPipeServer(socket => {
    server.close()
    socket.on('error', () => {})
    socket.end(body)
  })
  server.listen(address)
  await once(server, 'listening')
  return { address, server }
}

async function sendUpstream(route, options) {
  try {
    return await sendUpstreamOnce(route, options)
  } catch (error) {
    // Connection and TLS handshake failures occur before curl sends the request.
    if (!/^upstream_transport_(7|35)$/.test(error.message) || options.signal?.aborted) throw error
    await delay(250, undefined, { signal: options.signal })
    return sendUpstreamOnce(route, options)
  }
}

async function sendUpstreamOnce(route, { method, headers, body, signal }) {
  const bodyPipe = body === undefined ? null : await openRequestBodyPipe(body)
  let process
  try {
    process = spawn('curl.exe', [
      '--disable', '--silent', '--no-buffer', '--include', '--suppress-connect-headers',
      '--http1.1', '--compressed', '--connect-timeout', '20', '--max-time', '145', '--config', '-',
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, signal })
  } catch (error) {
    bodyPipe?.server.close()
    throw error
  }
  const exit = once(process, 'close')
  // Observe shutdown as well as stdout. Credentials are passed only through stdin.
  exit.finally(() => bodyPipe?.server.close()).catch(() => {})
  process.stdin.on('error', () => {})
  const config = [
    `url = ${JSON.stringify(destination + '/' + route)}`,
    `request = ${JSON.stringify(method)}`,
    ...[...headers].map(([key, value]) => `header = ${JSON.stringify(key + ': ' + value)}`),
    ...(bodyPipe ? [`data-binary = ${JSON.stringify('@' + bodyPipe.address)}`] : []),
  ]
  process.stdin.end(config.join('\n') + '\n')
  const stream = process.stdout[Symbol.asyncIterator]()
  let buffer = Buffer.alloc(0)
  for (;;) {
    const boundary = buffer.indexOf('\r\n\r\n')
    if (boundary < 0) {
      const { done, value } = await stream.next()
      if (done) {
        const [code] = await exit
        throw new Error(`upstream_transport_${code}`)
      }
      buffer = Buffer.concat([buffer, value])
      continue
    }
    const [statusLine, ...head] = buffer.subarray(0, boundary).toString('latin1').split('\r\n')
    const status = Number(/^HTTP\/\S+ (\d+)/.exec(statusLine)?.[1])
    if (!status) throw new Error('invalid_upstream_headers')
    buffer = buffer.subarray(boundary + 4)
    if (status < 200) continue
    const outputHeaders = new Headers()
    for (const line of head) {
      const colon = line.indexOf(':')
      if (colon !== -1) outputHeaders.append(line.slice(0, colon), line.slice(colon + 1).trim())
    }
    const responseBody = Readable.from(async function* () {
      if (buffer.length) yield buffer
      for (;;) {
        const next = await stream.next()
        if (next.done) break
        yield next.value
      }
      const [code] = await exit
      if (code !== 0) throw new Error(`upstream_transport_${code}`)
    }())
    return { status, headers: outputHeaders, body: responseBody }
  }
}

class RequestTooLarge extends Error {
  constructor(bodyBytes, limitBytes) {
    super(`Local T gateway received a request larger than its ${limitBytes / (1024 * 1024)} MiB limit.`)
    this.bodyBytes = bodyBytes
    this.limitBytes = limitBytes
  }
}

async function readBody(request, limitBytes = maxPanelRequestBytes) {
  const declaredBytes = Number(request.headers['content-length'])
  if (declaredBytes > limitBytes) throw new RequestTooLarge(declaredBytes, limitBytes)
  const chunks = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limitBytes) throw new RequestTooLarge(size, limitBytes)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function evidenceMarkers(body) {
  return {
    old: body.includes(pilot.old),
    needed: body.includes(pilot.needed),
    goal: body.includes(pilot.goal),
  }
}

async function audit(record) {
  await appendFile(auditPath, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n')
}

function reviewOutput(json) {
  return (json.output ?? []).flatMap(item => item.content ?? [])
    .filter(part => part.type === 'output_text').map(part => part.text).join('')
}

async function reviewStep(model, headers, signal, instructions, input, stage, tools, effort) {
  const reviewHeaders = new Headers(headers)
  for (const key of ['session_id', 'x-codex-turn-state', 'x-codex-turn-metadata', 'x-client-request-id']) {
    reviewHeaders.delete(key)
  }
  reviewHeaders.set('content-type', 'application/json')
  reviewHeaders.set('accept', 'text/event-stream')
  const options = {
    method: 'POST', headers: reviewHeaders, signal,
    body: JSON.stringify({
      model, instructions, stream: true, store: false,
      reasoning: { effort },
      include: ['reasoning.encrypted_content'],
      input,
      ...(tools.length ? { tools } : {}),
    }),
  }
  const response = await sendUpstream('responses', options)
  if (response.status !== 200) {
    await response.body.toArray()
    throw new Error(`review_${stage}_upstream_${response.status}`)
  }
  const chunks = await response.body.toArray()
  const stream = Buffer.concat(chunks).toString('utf8')
  let output = ''
  let result
  for (const line of stream.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const data = line.slice(6).trim()
    if (data === '[DONE]') continue
    const event = JSON.parse(data)
    if (event.type === 'response.output_text.delta') output += event.delta
    if (event.type === 'response.completed') {
      result = event.response
      output = reviewOutput(event.response ?? {}) || output
    }
  }
  if (!result) throw new Error(`review_${stage}_incomplete`)
  return { text: output, items: result.output ?? [], usage: result.usage ?? {} }
}

const evidenceTool = {
  type: 'function', name: 'context_history',
  description: 'Look up a source, step, exchange or experience by ref, or search indexed experiences. Use next_offset as offset for the next page of a source.',
  parameters: { type: 'object', properties: { ref: { type: 'string' }, query: { type: 'string' },
    offset: { type: 'integer', minimum: 0 },
    source_offset: { type: 'integer', minimum: 0, description: 'Use next_source_offset for more records.' } }, additionalProperties: false },
}

const fileTools = [
  { type: 'function', name: 'read', description: 'Read a known relative text file in the authorized work folder.',
    parameters: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string' } } } },
  { type: 'function', name: 'read_image', description: 'Inspect a known relative image file in the authorized work folder.',
    parameters: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string' } } } },
]

async function askModel(model, headers, signal, instructions, packet, stage, { lookup, effort = 'low', workspaceRoot } = {}) {
  const start = Date.now()
  const usage = { input_tokens: 0, output_tokens: 0, input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 } }
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: JSON.stringify(packet) }] }]
  const tools = lookup ? [evidenceTool] : []
  if (lookup && workspaceRoot) tools.push(...fileTools)
  for (let step = 0; step < 6; step++) {
    const result = await reviewStep(model, headers, signal, instructions, input, stage, tools, effort)
    usage.input_tokens += result.usage.input_tokens ?? 0
    usage.output_tokens += result.usage.output_tokens ?? 0
    usage.input_tokens_details.cached_tokens += result.usage.input_tokens_details?.cached_tokens ?? 0
    usage.output_tokens_details.reasoning_tokens += result.usage.output_tokens_details?.reasoning_tokens ?? 0
    const calls = result.items.filter(item => item.type === 'function_call')
    if (!calls.length && result.text) {
      await audit({ route: 'curator', stage, status: 200, completed: true, toolSteps: step })
      return { text: result.text, usage, elapsedMs: Date.now() - start }
    }
    if (!lookup || !calls.length || calls.length > 6) throw new Error(`review_${stage}_incomplete`)
    input.push(...result.items)
    for (const call of calls) {
      let evidence = 'No evidence available.'
      try {
        if (call.name === 'context_history') {
          const { ref, query, offset, source_offset } = JSON.parse(call.arguments)
          if (typeof ref === 'string' || typeof query === 'string') {
            evidence = JSON.stringify(lookup({
              ref: typeof ref === 'string' ? ref.slice(0, 140) : undefined,
              query: typeof query === 'string' ? query.slice(0, 160) : undefined,
              offset, source_offset,
            }))
            if (evidence.length > 12_000) evidence = 'The evidence is too large. Request a narrower source reference.'
          }
        } else if (workspaceRoot && ['read', 'read_image'].includes(call.name)) {
          evidence = await readEvidence(workspaceRoot, JSON.parse(call.arguments).path, call.name === 'read_image')
        }
      } catch { /* The model can continue with the frozen dialogue. */ }
      input.push({ type: 'function_call_output', call_id: call.call_id, output: evidence })
    }
  }
  throw new Error(`review_${stage}_incomplete`)
}

async function forward(request, response, route, search, { pilotOnly, full, runtime }) {
  const headers = upstreamHeaders(request)
  if (route === 'models') {
    const started = Date.now()
    const result = await modelCatalog.get(search, headers)
    await audit({ route, status: result.status, bodyBytes: result.body.length,
      ms: Date.now() - started, clientClosed: response.destroyed })
    if (response.destroyed) return
    response.writeHead(result.status, {
      'content-type': result.headers.get('content-type') ?? 'application/json',
      'cache-control': result.headers.get('cache-control') ?? 'private, max-age=0',
      'content-length': result.body.length,
    }).end(result.body)
    return
  }
  if (!headers.has('authorization')) {
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end('{"error":{"message":"The Codex provider must use ChatGPT authentication."}}')
    return
  }
  const controller = new AbortController()
  response.once('close', () => {
    if (!response.writableFinished) controller.abort()
  })
  const incoming = request.method === 'POST' ? await readBody(request, maxModelRequestBytes) : undefined
  let outbound = incoming
  let decision
  let reviewIssue
  let itemCounts
  let removalOnly
  let context
  const before = incoming && evidenceMarkers(incoming)
  // The pilot checks a complete HTTP input, since a continuation reference can hide earlier items.
  if (incoming && full) {
    const body = JSON.parse(incoming)
    const identity = requestIdentity(headers, body)
    const ask = (model, instructions, packet, stage, options) => askModel(
      model, headers, AbortSignal.timeout(150_000), instructions, packet, stage,
      { ...options, effort: runtime.store.policy(identity.session).reviewEffort },
    )
    try {
      context = await runtime.prepare(route, body, identity, ask, controller.signal)
      if (context?.removed.length) {
        outbound = Buffer.from(JSON.stringify(context.body))
        itemCounts = [body.input.length, context.body.input.length]
        const removed = new Set(context.removed)
        removalOnly = outbound.toString('utf8') === JSON.stringify({
          ...body, input: body.input.filter((_, position) => !removed.has(position)),
        })
      }
      if (!context) reviewIssue = identity ? 'full_input_unavailable' : 'session_id_unavailable'
    } catch {
      reviewIssue = 'curator_prepare_failed'
    }
  } else if (incoming && route === 'responses' && (!pilotOnly || before.goal)) {
    const body = JSON.parse(incoming)
    if (Array.isArray(body.input) && !body.previous_response_id && !body.conversation && typeof body.model === 'string') {
      const key = hash(incoming)
      if (!reviews.has(key)) {
        const prompt = async (instructions, packet, stage) => (await askModel(
          body.model, headers, AbortSignal.any([controller.signal, AbortSignal.timeout(150_000)]),
          instructions, packet, stage)).text
        reviews.set(key, review(body.input, prompt, { pilotOnly }))
        if (reviews.size > 16) reviews.delete(reviews.keys().next().value)
      }
      try {
        decision = await reviews.get(key)
      } catch (error) {
        reviews.delete(key)
        reviewIssue = /^(review_|invalid_|unknown_|unindexed_|conflicting_|protected_|duplicate_|unreferenced_|parse_|unparseable|upstream_transport_)/.test(error.message)
          && /^[a-z_0-9]+$/.test(error.message) ? error.message : error.code ?? error.name
      }
      if (decision?.selected.length) {
        outbound = Buffer.from(JSON.stringify({ ...body, input: decision.input }))
        itemCounts = [body.input.length, decision.input.length]
      }
    } else if (before.goal) {
      reviewIssue = 'full_input_unavailable'
    }
  }
  if (outbound) headers.set('content-type', 'application/json')
  headers.set('accept', route.startsWith('responses') ? 'text/event-stream, application/json' : 'application/json')
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(150_000)])
  const send = body => sendUpstream(route + search, {
    method: request.method, headers, body, signal,
  })
  let upstream
  try {
    upstream = await send(outbound)
    if (context?.removed.length && [400, 422].includes(upstream.status)) {
      await upstream.body.toArray()
      runtime.rejected(context)
      context = null
      reviewIssue = 'upstream_rejected_curated_input'
      outbound = incoming
      itemCounts = undefined
      removalOnly = undefined
      upstream = await send(incoming)
    }
  } catch (error) {
    runtime.rejected(context)
    throw error
  }
  let completed = false
  let tail = ''
  let usage
  const decoder = new StringDecoder('utf8')
  const inspect = new Transform({
    transform(chunk, _encoding, next) {
      const lines = (tail + decoder.write(chunk)).split('\n')
      tail = lines.pop()
      for (const line of lines) {
        if (!line.startsWith('data:') || !line.includes('response.completed')) continue
        try {
          const event = JSON.parse(line.slice(5))
          if (event.type !== 'response.completed') continue
          completed = true
          usage = event.response?.usage
        } catch { /* Only a parsed response completion can commit a view. */ }
      }
      next(null, chunk)
    },
  })
  const outgoingHeaders = {}
  for (const [key, value] of upstream.headers) {
    if (key === 'content-type' || key === 'x-request-id' || key === 'x-codex-turn-state'
      || key.startsWith('x-ratelimit-') || key.startsWith('x-codex-') || key === 'retry-after') outgoingHeaders[key] = value
  }
  response.writeHead(upstream.status, outgoingHeaders)
  try {
    await pipeline(upstream.body, inspect, response)
  } catch (error) {
    if (!completed || error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
  } finally {
    if (context) {
      if (upstream.status === 200 && (completed || route === 'responses/compact')) runtime.accepted(context, usage)
      else runtime.rejected(context)
    }
    if (route === 'responses') await audit({
      route, status: upstream.status, completed, bodyBytes: incoming.length,
      selected: decision?.selected ?? context?.proposed.map(unit => unit.ref) ?? [],
      removed: decision?.removed ?? context?.removed ?? [], reviewIssue,
      itemCounts, removalOnly, changed: outbound !== incoming, receivedHash: hash(incoming), sentHash: hash(outbound),
      session: context?.id, mode: full ? 'curator' : 'pilot',
      goalEvidence: decision?.goalEvidence, protectedExchanges: decision?.protectedExchanges,
      ...(before.goal || before.old || before.needed ? { before, after: evidenceMarkers(outbound) } : {}),
    })
  }
}

const port = Number(process.argv[2] ?? 16839)
const pilotOnly = !process.argv.includes('--review-ordinary-turns')
const store = new CuratorStore()
const runtime = new CuratorRuntime(store)
const directory = new ThreadDirectory()
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  if (request.headers.host !== `127.0.0.1:${port}`) {
    response.writeHead(403).end()
    return
  }
  if (url.pathname === '/curator' || url.pathname.startsWith('/curator/')) {
    await servePanel(request, response, url, store, readBody, directory)
    return
  }
  if (request.headers.origin) {
    response.writeHead(403).end()
    return
  }
  if (request.method === 'GET' && url.pathname === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      ready: true, pilotOnly, curator: true, namedSessions: true, bufferedModelCatalog: true, markerFreeOffload: true,
      largeRequestBodyPipe: true, measuredOccupancy: true, maxModelRequestBytes, transientConnectRetry: true,
      snapshotReview: true,
    }))
    return
  }
  const match = routePattern.exec(url.pathname)
  const route = match?.[2]
  if (!route || request.method !== (route === 'models' ? 'GET' : 'POST')) {
    response.writeHead(404).end()
    return
  }
  try {
    await forward(request, response, route, url.search, { pilotOnly, full: Boolean(match[1]), runtime })
  } catch (error) {
    if (error instanceof RequestTooLarge) {
      await audit({ route, status: 413, transportIssue: 'local_request_limit',
        bodyBytes: error.bodyBytes, limitBytes: error.limitBytes })
      response.writeHead(413, { 'content-type': 'application/json', connection: 'close' })
        .end(JSON.stringify({ error: { code: 'local_request_limit', message: error.message } }))
      return
    }
    const status = 502
    const cause = error.cause?.code ?? error.code
    const transportIssue = /^upstream_transport_\d+$/.test(error.message) ? error.message
      : typeof cause === 'string' && /^[A-Z_0-9]+$/.test(cause) ? cause : error.name
    const message = transportIssue === 'upstream_transport_35'
      ? 'Local T gateway could not complete the TLS handshake with the upstream service.'
      : 'Local T gateway request failed.'
    await audit({ route, status, transportIssue })
    if (!response.headersSent) response.writeHead(status, { 'content-type': 'application/json' })
    if (!response.writableEnded) response.end(JSON.stringify({ error: { code: transportIssue, message } }))
  }
})
server.listen(port, '127.0.0.1')

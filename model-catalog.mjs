import { createHash } from 'node:crypto'

const defaultLifetime = 60_000
const maxCatalogBytes = 8 * 1024 * 1024

function cacheLifetime(headers) {
  const policy = headers.get('cache-control') ?? ''
  if (/\b(?:no-store|no-cache)\b/i.test(policy)) return 0
  const seconds = /\bmax-age\s*=\s*(\d+)/i.exec(policy)?.[1]
  const age = Number(headers.get('age')) || 0
  return seconds === undefined ? defaultLifetime
    : Math.max(0, Math.min(10 * defaultLifetime, (Number(seconds) - age) * 1000))
}

export class ModelCatalog {
  #cache = new Map()
  #pending = new Map()

  constructor(fetchCatalog) {
    this.fetchCatalog = fetchCatalog
  }

  async get(search, headers) {
    const auth = headers.get('authorization')
    if (!auth) return { status: 401, headers: new Headers({ 'content-type': 'application/json' }),
      body: Buffer.from('{"error":{"message":"Codex model discovery requires ChatGPT authentication."}}') }

    const key = createHash('sha256')
      .update(JSON.stringify([auth, headers.get('chatgpt-account-id'), search])).digest('hex')
    const cached = this.#cache.get(key)
    if (cached?.expiry > Date.now()) return cached.result

    if (!this.#pending.has(key)) {
      const job = this.#load(search, headers).then(result => {
        const lifetime = result.status === 200 ? cacheLifetime(result.headers) : 0
        if (lifetime) {
          this.#cache.set(key, { expiry: Date.now() + lifetime, result })
          if (this.#cache.size > 12) this.#cache.delete(this.#cache.keys().next().value)
        } else this.#cache.delete(key)
        return result
      }).finally(() => this.#pending.delete(key))
      this.#pending.set(key, job)
    }
    return await this.#pending.get(key)
  }

  async #load(search, headers) {
    const outgoing = new Headers(headers)
    outgoing.set('accept', 'application/json')
    // Catalog discovery is independent of the picker's retry or cancellation.
    const upstream = await this.fetchCatalog('models' + search, {
      method: 'GET', headers: outgoing, signal: AbortSignal.timeout(20_000),
    })
    const chunks = []
    let size = 0
    for await (const chunk of upstream.body) {
      size += chunk.length
      if (size > maxCatalogBytes) throw new Error('model_catalog_too_large')
      chunks.push(chunk)
    }
    const body = Buffer.concat(chunks)
    if (upstream.status === 200 && !Array.isArray(JSON.parse(body).models)) {
      throw new Error('invalid_model_catalog')
    }
    return { status: upstream.status, headers: upstream.headers, body }
  }
}

import { readFile } from 'node:fs/promises'

const assets = new Map([
  ['/curator', ['panel.html', 'text/html; charset=utf-8']],
  ['/curator/panel.css', ['panel.css', 'text/css; charset=utf-8']],
  ['/curator/panel.js', ['panel.js', 'text/javascript; charset=utf-8']],
])
const sessionPattern = /^[0-9a-f-]{36}$/i

export async function servePanel(request, response, url, store, readBody, directory) {
  const send = (status, value) => response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  }).end(JSON.stringify(value))
  try {
    const asset = assets.get(url.pathname)
    if (request.method === 'GET' && asset) {
      const [name, type] = asset
      const content = await readFile(new URL('./' + name, import.meta.url))
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'" })
      response.end(content)
      return
    }
    const session = url.searchParams.get('session') ?? ''
    if (session && !sessionPattern.test(session)) return send(400, { error: '会话 ID 格式无效' })
    if (request.method === 'GET') {
      if (url.pathname === '/curator/sessions') {
        return send(200, await directory.list(store.sessions(), session, (url.searchParams.get('q') ?? '').trim().slice(0, 120)))
      }
      if (url.pathname === '/curator/status') {
        const range = url.searchParams.get('limit')
        return send(200, store.status(session, range === 'all' ? null : [20, 50, 100].find(n => String(n) === range) ?? 50))
      }
      if (url.pathname === '/curator/history') {
        return send(200, store.lookup(session, { query: url.searchParams.get('q'), ref: url.searchParams.get('ref') }))
      }
    }
    if (request.method === 'POST' && url.pathname === '/curator/settings') {
      if (request.headers.origin !== 'http://' + request.headers.host
        || !request.headers['content-type']?.startsWith('application/json')) return send(403, { error: '请通过本地面板修改' })
      return send(200, store.setPolicy(session, JSON.parse(await readBody(request))))
    }
    return send(404, { error: '接口不存在' })
  } catch (error) {
    if (!response.headersSent) send(error instanceof RangeError || error instanceof SyntaxError ? 400 : 500, {
      error: error instanceof RangeError ? '设置值超出允许范围' : '本地面板请求失败',
    })
  }
}

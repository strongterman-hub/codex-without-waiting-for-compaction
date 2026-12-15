import { createInterface } from 'node:readline'
import { CuratorStore } from './runtime.mjs'

const store = new CuratorStore()
const resourceUri = 'ui://context-curator/status'
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const sessionField = { type: 'string', description: 'The exact Codex session ID to inspect.' }
const tools = [
  {
    name: 'context_history',
    description: 'Retrieve original evidence from this Codex conversation by a Context Curator experience or source reference, or search indexed experiences and archived originals.',
    inputSchema: { type: 'object', required: ['session'], additionalProperties: false,
      properties: { session: sessionField, ref: { type: 'string' }, query: { type: 'string' },
        offset: { type: 'integer', minimum: 0, description: 'Use next_offset for the next page of a source.' },
        source_offset: { type: 'integer', minimum: 0, description: 'Use next_source_offset for more sources of an experience.' } } },
    annotations: readOnly,
  },
  {
    name: 'curator_panel',
    description: 'Show the Context Curator session status and local settings panel.',
    inputSchema: { type: 'object', required: ['session'], additionalProperties: false,
      properties: { session: sessionField } },
    annotations: readOnly,
    _meta: { ui: { resourceUri }, 'openai/ui': { entrypoints: [{ type: 'thread' }] } },
  },
]

const widget = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>body{font:14px system-ui;margin:16px;color:light-dark(#202320,#e7ede6);color-scheme:light dark}h2{font-size:17px;margin:0 0 8px}p{margin:6px 0}a{color:inherit}</style>
<h2>Context Curator</h2><p id="state">正在读取审查状态</p><a id="panel" target="_blank" rel="noopener">打开设置与趋势图</a>
<script type="module">
const state=document.getElementById('state'), panel=document.getElementById('panel');
parent.postMessage({jsonrpc:'2.0',id:1,method:'ui/initialize',params:{appInfo:{name:'Context Curator',version:'0.2.1'},appCapabilities:{},protocolVersion:'2026-01-26'}},'*');
addEventListener('message',({data})=>{
  if(data?.id===1 && data.result){parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/initialized'},'*')}
  if(data?.method!=='ui/notifications/tool-result')return;
  const result=data.params?.structuredContent;
  if(!result)return;
  state.textContent='已归档 '+result.archived+' 项，审查 '+(result.job?'进行中':'空闲');
  if(/^http:\/\/127\.0\.0\.1:16839\/curator\?session=/.test(result.panel))panel.href=result.panel;
});
</script></html>`

function result(value) {
  return { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] }
}

async function dispatch(method, params) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: params.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'context-curator', version: '0.2.1' } }
    case 'ping': return {}
    case 'tools/list': return { tools }
    case 'resources/list':
      return { resources: [{ uri: resourceUri, name: 'Context Curator', mimeType: 'text/html;profile=mcp-app' }] }
    case 'resources/read':
      if (params.uri !== resourceUri) throw new Error('Unknown Curator resource')
      return { contents: [{ uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text: widget }] }
    case 'tools/call': {
      const args = params.arguments ?? {}
      if (!store.sessions().some(entry => entry.id === args.session)) {
        return { content: [{ type: 'text', text: 'Unknown Context Curator session' }], isError: true }
      }
      if (params.name === 'context_history') return result({ evidence: store.lookup(args.session, args) })
      if (params.name !== 'curator_panel') throw new Error('Unknown Curator tool')
      const status = store.status(args.session, 20)
      return result({ session: args.session, archived: status.archived, job: status.job, usage: status.usage,
        panel: 'http://127.0.0.1:16839/curator?session=' + args.session })
    }
    default: throw new Error('Unsupported Curator method')
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  let request
  try {
    request = JSON.parse(line)
    if (request.id === undefined) continue
    const value = await dispatch(request.method, request.params ?? {})
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: value }) + '\n')
  } catch (error) {
    if (request?.id !== undefined) process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: request.id, error: { code: -32602, message: error.message },
    }) + '\n')
  }
}

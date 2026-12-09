import { open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, parse, relative, resolve, sep } from 'node:path'

const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'],
])

export async function readEvidence(directory, name, image = false) {
  if (!directory || typeof name !== 'string' || !name.trim() || isAbsolute(name) || /[:\0]/.test(name)) {
    throw new Error('A relative path in the selected project is required')
  }
  const root = await realpath(directory)
  if (parse(root).root === root || root.startsWith('\\\\')) throw new Error('Select a local project folder')
  const target = await realpath(resolve(root, name))
  const boundary = relative(root, target)
  if (!boundary || boundary === '..' || boundary.startsWith('..' + sep) || isAbsolute(boundary)) {
    throw new Error('The file is outside the selected project')
  }
  const mime = imageTypes.get(extname(target).toLowerCase())
  if (image && !mime) throw new Error('The image must be PNG, JPEG, WebP or GIF')
  const handle = await open(target, 'r')
  try {
    const stat = await handle.stat()
    const limit = image ? 1_000_000 : 12_000
    if (!stat.isFile() || (image && stat.size > limit)) throw new Error('The item is not a supported file')
    const data = Buffer.alloc(Math.min(stat.size, limit))
    const { bytesRead } = await handle.read(data)
    const bytes = data.subarray(0, bytesRead)
    if (image) return [{ type: 'input_image', image_url: `data:${mime};base64,${bytes.toString('base64')}`, detail: 'low' }]
    if (bytes.includes(0)) throw new Error('The file is not plain text')
    return JSON.stringify({ path: boundary, observed_at: new Date().toISOString(), truncated: stat.size > limit,
      text: bytes.toString('utf8') })
  } finally {
    await handle.close()
  }
}

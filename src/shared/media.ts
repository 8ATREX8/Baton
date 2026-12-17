import { msg } from './locale'
/** Images Baton can show from its own stores. SVG is only ever shown through <img>, which runs no script. */
export const MEDIA_PREVIEW_BYTES = 10 * 1024 * 1024
export const SVG_SOURCE_LIMIT = 1024 * 1024

export const rasterTypes: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp'
}

export interface MediaBytes { mimeType: string; data: Uint8Array }

const ascii = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end))

/** The raster type from the file header, never from a name or a declared type. */
export function rasterType(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (/^GIF8[79]a$/.test(ascii(bytes, 0, 6))) return 'image/gif'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp'
}

/** An SVG document: optional BOM, XML declaration, comments and doctype, then the <svg> root. */
export function isSvgSource(text: string): boolean {
  if (text.length > SVG_SOURCE_LIMIT || text.includes('\0')) return false
  return /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*|<!DOCTYPE svg[^>]*>\s*)*<svg[\s/>]/i.test(text)
}

/** The preview type for a file name, or undefined when Baton shows the file as text or not at all. */
export function imageTypeForName(name: string): string | undefined {
  const extension = /\.([^./\\]+)$/.exec(name)?.[1].toLowerCase()
  if (!extension) return
  if (extension === 'svg') return 'image/svg+xml'
  return Object.hasOwn(rasterTypes, extension) ? rasterTypes[extension] : undefined
}

/** Checks bytes read for a file name. Returns the type to show, or throws when the header disagrees with the name. */
export function checkedImage(name: string, bytes: Uint8Array): string {
  const expected = imageTypeForName(name)
  if (!expected) throw new Error(msg('只能预览 PNG、JPEG、GIF、WebP 或 SVG 图片'))
  if (expected === 'image/svg+xml') {
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Error(msg('SVG 文件不是有效的 UTF-8 文本')) }
    if (!isSvgSource(text)) throw new Error(msg('文件内容不是 SVG 图片'))
    return expected
  }
  const actual = rasterType(bytes)
  if (actual !== expected) throw new Error(msg('图片内容与文件类型不符'))
  return actual
}

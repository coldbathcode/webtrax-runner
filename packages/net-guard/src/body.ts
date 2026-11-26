/**
 * Reading response bodies with a cap (COR-11). The crawler reads at most a few
 * megabytes of an HTML page and nothing of other content types; without a
 * cap, one huge or endless response holds memory and a connection for the
 * whole crawl. Counts decoded bytes (after gzip or brotli), so a small
 * compressed bomb cannot get past it.
 */
import type { Response } from 'undici'

/** Default cap for HTML pages: 5 MB (pipeline doc §2). */
export const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024

export interface CappedBody { bytes: Uint8Array; truncated: boolean }

export async function readBodyCapped(response: Response, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<CappedBody> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const room = maxBytes - size
    if (value.byteLength > room) {
      chunks.push(value.subarray(0, room))
      size += room
      truncated = true
      await reader.cancel().catch(() => {})
      break
    }
    chunks.push(value)
    size += value.byteLength
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const c of chunks) {
    bytes.set(c, offset)
    offset += c.byteLength
  }
  return { bytes, truncated }
}

const decoderFor = (label: string | undefined): TextDecoder | null => {
  if (!label) return null
  try { return new TextDecoder(label.trim().toLowerCase()) } catch { return null }
}

/**
 * Decodes a body by the encoding it declares (V2-COR-11), in the order
 * browsers use: a byte order mark, then the Content-Type charset, then a
 * `<meta charset>`, http-equiv or `<?xml encoding>` in the first 1024 bytes,
 * then UTF-8. A label TextDecoder does not know is ignored. A page that names
 * UTF-16 in its markup is read as UTF-8, as the HTML standard says (the
 * markup could not have been read to find it otherwise).
 */
export function decodeBody(bytes: Uint8Array, contentType: string | null | undefined): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes)
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  const fromHeader = decoderFor(/charset\s*=\s*["']?([^"';\s]+)/i.exec(contentType ?? '')?.[1])
  if (fromHeader) return fromHeader.decode(bytes)
  const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, 1024))
  const declared = /<meta[^>]+charset\s*=\s*["']?([^"'\s/>;]+)/i.exec(head)?.[1] ?? /^\s*<\?xml[^>]*encoding\s*=\s*["']([^"']+)/i.exec(head)?.[1]
  const fromPage = decoderFor(declared)
  if (fromPage && !fromPage.encoding.startsWith('utf-16')) return fromPage.decode(bytes)
  return new TextDecoder('utf-8').decode(bytes)
}

/** Reads a capped body and decodes it by its declared encoding (`decodeBody`). */
export async function readTextCapped(response: Response, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<{ text: string; truncated: boolean }> {
  const { bytes, truncated } = await readBodyCapped(response, maxBytes)
  return { text: decodeBody(bytes, response.headers.get('content-type')), truncated }
}

/** Releases a response without reading it (non-HTML bodies, HEAD fallbacks). */
export async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {})
}

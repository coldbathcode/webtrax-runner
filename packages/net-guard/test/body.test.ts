// Decoding page bodies by their declared encoding (V2-COR-11).
import { describe, expect, it } from 'vitest'
import { gzipSync } from 'node:zlib'
import { decodeBody, gunzipCapped, isGzip } from '../src'

const latin1 = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)))
const utf8 = (s: string) => new TextEncoder().encode(s)

describe('decodeBody', () => {
  it('honours the Content-Type charset', () => {
    expect(decodeBody(latin1('<a href="/café">'), 'text/html; charset=ISO-8859-1')).toBe('<a href="/café">')
    expect(decodeBody(latin1('<a href="/café">'), 'text/html; charset="windows-1252"')).toBe('<a href="/café">')
  })
  it('reads <meta charset> and the http-equiv form in the first 1024 bytes when the header says nothing', () => {
    expect(decodeBody(latin1('<meta charset="iso-8859-1"><p>café</p>'), 'text/html')).toBe('<meta charset="iso-8859-1"><p>café</p>')
    expect(decodeBody(latin1('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><p>é</p>'), 'text/html')).toContain('<p>é</p>')
    // Too late to count: browsers only look at the start.
    expect(decodeBody(latin1(`${' '.repeat(1100)}<meta charset="iso-8859-1">é`), 'text/html')).toContain('�')
  })
  it('reads an XML declaration (sitemaps)', () => {
    expect(decodeBody(latin1('<?xml version="1.0" encoding="ISO-8859-1"?><loc>/café</loc>'), 'application/xml')).toContain('/café')
  })
  it('lets a byte order mark win, as browsers do, and the header win over the page', () => {
    expect(decodeBody(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('café')]), 'text/html; charset=iso-8859-1')).toBe('café')
    expect(decodeBody(utf8('<meta charset="iso-8859-1">café'), 'text/html; charset=utf-8')).toBe('<meta charset="iso-8859-1">café')
  })
  it('falls back to UTF-8 with no label or one it does not know', () => {
    expect(decodeBody(utf8('café'), undefined)).toBe('café')
    expect(decodeBody(utf8('café'), 'text/html; charset=klingon')).toBe('café')
    expect(decodeBody(utf8('<meta charset="utf-16">café'), 'text/html')).toBe('<meta charset="utf-16">café')
  })
})

describe('gunzipCapped (V2-COR-14)', () => {
  it('knows gzip by its magic bytes', () => {
    expect(isGzip(gzipSync('x'))).toBe(true)
    expect(isGzip(utf8('<urlset>'))).toBe(false)
    expect(isGzip(new Uint8Array([0x1f]))).toBe(false)
  })
  it('gunzips a whole stream', async () => {
    const r = await gunzipCapped(gzipSync('<urlset><url><loc>/a</loc></url></urlset>'), 1024)
    expect(new TextDecoder().decode(r.bytes)).toBe('<urlset><url><loc>/a</loc></url></urlset>')
    expect(r.truncated).toBe(false)
  })
  it('stops a gzip bomb at the cap', async () => {
    const bomb = gzipSync(Buffer.alloc(50 * 1024 * 1024, 0x61))
    expect(bomb.byteLength).toBeLessThan(100 * 1024)
    const r = await gunzipCapped(bomb, 64 * 1024)
    expect(r.bytes.byteLength).toBe(64 * 1024)
    expect(r.truncated).toBe(true)
  })
  it('keeps what a stream cut short holds, and says it is not whole', async () => {
    const whole = gzipSync(Buffer.from('<loc>/a</loc>'.repeat(10_000)))
    const r = await gunzipCapped(whole.subarray(0, Math.floor(whole.byteLength / 2)), 10 * 1024 * 1024)
    expect(r.truncated).toBe(true)
    expect(new TextDecoder().decode(r.bytes).startsWith('<loc>/a</loc>')).toBe(true)
  })
})

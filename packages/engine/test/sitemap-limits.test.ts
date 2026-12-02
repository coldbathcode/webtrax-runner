// V2-COR-14 follow-ups (issue #21): the work a sitemap costs stops at what the
// run may keep. parseSitemap is wrapped so the test sees how many locations
// each sitemap actually produced, which is what the caps bound.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { crawl, HostThrottle, MemorySink } from '../src'
import * as sitemap from '../src/sitemap'

vi.mock('../src/sitemap', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/sitemap')>()
  return { ...real, parseSitemap: vi.fn(real.parseSitemap) }
})
const parsed = () => vi.mocked(sitemap.parseSitemap).mock.results.map((r) => (r.value as sitemap.ParsedSitemap).locs.length)
afterEach(() => { vi.mocked(sitemap.parseSitemap).mockClear() })

const serve = async (handler: (url: string, host: string) => string | null) => {
  const asked: string[] = []
  const s = http.createServer((req, res) => {
    const url = req.url ?? '/'
    asked.push(url)
    const xml = handler(url, req.headers.host ?? '')
    if (xml !== null) { res.writeHead(200, { 'content-type': 'application/xml' }); return res.end(xml) }
    if (url === '/robots.txt' || url.endsWith('.xml')) { res.writeHead(404); return res.end() }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><html lang="en"><title>P</title><body><p>x</p></body></html>')
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return { at: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, asked, close: () => new Promise<void>((r) => s.close(() => r())) }
}
const run = (at: string, options: { maxSitemaps?: number } = {}) => crawl(
  { spec_version: 1, job_id: 's', target: { start_url: `${at}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50, max_pages: 1 } },
  { sink: new MemorySink(), throttle: new HostThrottle(), options: { retryDelayMs: 1, ...options } },
)

describe('sitemap caps (V2-COR-14 follow-ups)', () => {
  it('queues no more index children than may be read', async () => {
    const srv = await serve((url, host) => {
      if (url === '/sitemap.xml') return `<sitemapindex>${Array.from({ length: 1000 }, (_, i) => `<sitemap><loc>http://${host}/c/${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`
      if (url.startsWith('/c/')) return '<urlset></urlset>'
      return null
    })
    try {
      const r = await run(srv.at, { maxSitemaps: 5 })
      expect(r.site!.sitemapUrls).toEqual([`${srv.at}/sitemap.xml`, ...[0, 1, 2, 3].map((i) => `${srv.at}/c/${i}.xml`)])
      expect(srv.asked.filter((u) => u.startsWith('/c/'))).toHaveLength(4)
      // The index produced only the four children there was room for, not a thousand.
      expect(parsed()[0]).toBe(4)
    } finally { await srv.close() }
  })

  it('does not spend a queue slot on a child already read or queued', async () => {
    const srv = await serve((url, host) => {
      const index = (...c: string[]) => `<sitemapindex>${c.map((p) => `<sitemap><loc>http://${host}/${p}</loc></sitemap>`).join('')}</sitemapindex>`
      if (url === '/sitemap.xml') return index('a.xml')
      if (url === '/a.xml') return index('sitemap.xml', 'a.xml', 'b.xml')
      if (url === '/b.xml') return '<urlset></urlset>'
      return null
    })
    try {
      const r = await run(srv.at, { maxSitemaps: 3 })
      expect(r.site!.sitemapUrls).toEqual([`${srv.at}/sitemap.xml`, `${srv.at}/a.xml`, `${srv.at}/b.xml`])
    } finally { await srv.close() }
  })

  it('stops parsing a large sitemap at the entry cap', async () => {
    const srv = await serve((url, host) => url === '/sitemap.xml'
      ? `<urlset>${Array.from({ length: 50_000 }, (_, i) => `<url><loc>http://${host}/p/${i}</loc></url>`).join('')}</urlset>`
      : null)
    try {
      const r = await run(srv.at)
      // max_pages 1: the cap is the 5,000 floor, and parsing stopped there.
      expect(parsed()).toEqual([5000])
      expect(r.site!.edges.filter((e) => e.kind === 'sitemap')).toHaveLength(5000)
      expect(r.site!.sitemapTruncated).toBe(true)
    } finally { await srv.close() }
  }, 30_000)
})

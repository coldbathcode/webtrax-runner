// Results a customer can trust (the v2 review's V2-COR-01 to V2-COR-06): a run
// says when it did not see everything, a check that did not run is not a
// clean result, and a target that turned the check away is not broken.
import http from 'node:http'
import { gzipSync } from 'node:zlib'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RuleMeta } from '@webtrax/protocol'
import { couldNotVerify, crawl, HostThrottle, isBrokenOutcome, linkProblem, MemorySink, type CheckSuite } from '../src'

const page = (title: string, body: string) => `<!doctype html><html lang="en"><title>${title}</title><body><h1>${title}</h1>${body}</body></html>`
let origin: string
let server: http.Server
let headInFlight = 0
let headPeak = 0
const requests: string[] = []
beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    const html = (status: number, body: string) => { res.writeHead(status, { 'content-type': 'text/html' }); res.end(req.method === 'HEAD' ? '' : body) }
    const url = req.url ?? '/'
    if (url === '/') return html(200, page('Home', '<a href="/a">a</a> <a href="/b">b</a> <a href="/c">c</a> <a href="/d">d</a>'))
    if (/^\/[abcd]$/.test(url)) return html(200, page(`Page ${url}`, `<a href="${url}/deep">deeper</a>`))
    if (/^\/[abcd]\/deep$/.test(url)) return html(200, page(`Deep ${url}`, '<p>x</p>'))
    // A page whose links answer HEAD badly and GET well, or turn the check away.
    if (url === '/links') return html(200, page('Links', '<a href="/x/head-500.pdf">1</a> <a href="/x/head-reset.pdf">2</a> <a href="/x/login.pdf">3</a> <a href="/x/forbidden.pdf">4</a> <a href="/x/wall.pdf">5</a> <a href="/x/gone.pdf">6</a> <a href="/x/broken.pdf">7</a>'))
    if (url === '/x/head-500.pdf') { if (req.method === 'HEAD') { res.writeHead(500); return res.end() } res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end('%PDF') }
    if (url === '/x/head-reset.pdf') { if (req.method === 'HEAD') return req.socket.destroy(); res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end('%PDF') }
    if (url === '/x/login.pdf') { res.writeHead(401); return res.end() }
    if (url === '/x/forbidden.pdf') { res.writeHead(403); return res.end() }
    if (url === '/x/wall.pdf') { res.writeHead(999); return res.end() }
    if (url === '/x/gone.pdf') { res.writeHead(404); return res.end() }
    if (url === '/x/broken.pdf') { res.writeHead(500); return res.end() }
    // Forty links to files, each slow to answer, to see how many are asked for at once.
    if (url === '/many') return html(200, page('Many', Array.from({ length: 40 }, (_, i) => `<a href="/f/${i}.pdf">${i}</a>`).join(' ')))
    if (url.startsWith('/f/')) {
      headInFlight += 1
      headPeak = Math.max(headPeak, headInFlight)
      return setTimeout(() => { headInFlight -= 1; res.writeHead(200, { 'content-type': 'application/pdf' }); res.end() }, 40)
    }
    html(404, page('Not found', ''))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const spec = (start: string, limits: Record<string, number> = {}, suites: Record<string, { enabled: boolean }> = {}) =>
  ({ spec_version: 1 as const, job_id: 't', target: { start_url: `${origin}${start}` }, scope: { allow_private: true }, limits: { per_host_rps: 50, ...limits }, suites })
const deps = (extra: object = {}) => ({ sink: new MemorySink(), throttle: new HostThrottle(), options: { retryDelayMs: 1 }, ...extra })
const rule: RuleMeta = { id: 'seo.test', suite: 'seo', title: 'Test', version: 1, severity: 'low', why: 'w', fix: 'f', docs_slug: 'x', tags: [] }

describe('a crawl that did not see everything says so (V2-COR-02)', () => {
  it('is partial with page_limit when pages were left out, and lists what it did reach', async () => {
    const r = await crawl(spec('/', { max_pages: 3 }), deps())
    expect(r.summary).toMatchObject({ status: 'partial', stop_reason: 'page_limit', pages: { crawled: 3 } })
    // The pages it crawled, and the ones over the limit that it still checked as links.
    expect(r.reached.all.map((u) => u.replace(origin, '')).sort()).toEqual(['/', '/a', '/a/deep', '/b', '/b/deep', '/c', '/d'])
  })

  it('is partial with depth_limit when links went deeper than it may follow', async () => {
    const r = await crawl(spec('/', { max_depth: 1 }), deps())
    expect(r.summary).toMatchObject({ status: 'partial', stop_reason: 'depth_limit', pages: { crawled: 5 } })
  })

  it('is completed when it followed everything', async () => {
    const r = await crawl(spec('/'), deps())
    expect(r.summary.status).toBe('completed')
    expect(r.summary.stop_reason).toBeUndefined()
    expect(r.summary.pages.crawled).toBe(9)
  })
})

describe('a link is broken only when it is (V2-COR-03, V2-COR-04)', () => {
  it('confirms every failed HEAD with a GET, and does not call sign-in walls and refusals broken', async () => {
    requests.length = 0
    const r = await crawl(spec('/links'), deps())
    const link = (path: string) => r.site!.links.get(`${origin}${path}`)!
    // HEAD answered 500, or the connection was reset: the GET that followed was fine.
    expect(link('/x/head-500.pdf')).toMatchObject({ status: 200 })
    expect(link('/x/head-reset.pdf')).toMatchObject({ status: 200 })
    expect(requests).toContain('GET /x/head-500.pdf')
    expect(requests).toContain('GET /x/head-reset.pdf')
    for (const path of ['/x/login.pdf', '/x/forbidden.pdf', '/x/wall.pdf']) {
      expect(couldNotVerify(link(path)), path).toBe(true)
      expect(isBrokenOutcome(link(path)), path).toBe(false)
      expect(linkProblem(link(path)), path).toBeNull()
    }
    // Gone and failing on both HEAD and GET: broken.
    expect(linkProblem(link('/x/gone.pdf'))).toBe('http')
    expect(linkProblem(link('/x/broken.pdf'))).toBe('http')
    expect(couldNotVerify(link('/x/gone.pdf'))).toBe(false)
    expect(r.summary.links).toEqual({ checked: 7, broken: 2 })
  })
})

describe('link checks are bounded (V2-COR-05)', () => {
  it('runs a few at a time, and stops at the cap without calling the rest anything', async () => {
    headPeak = 0
    // The files are outside the crawl's scope, so each is a link to check, not a page to crawl.
    const many = { ...spec('/many'), scope: { allow_private: true, exclude: ['/f/'] }, limits: { per_host_rps: 50, concurrency: 16 } }
    const r = await crawl(many, deps({ options: { retryDelayMs: 1, linkCheckConcurrency: 4 } }))
    expect(headPeak).toBeGreaterThan(1)
    expect(headPeak).toBeLessThanOrEqual(4)
    expect(r.summary.links.checked).toBe(40)
    const capped = await crawl(many, deps({ options: { retryDelayMs: 1, maxLinkChecks: 10 } }))
    expect(capped.summary.links).toEqual({ checked: 10, broken: 0 })
    expect(capped.site!.linksNotChecked).toBe(30)
  })
})

describe('a check that did not run is not a clean result (V2-COR-01)', () => {
  it('marks a suite whose hook threw as incomplete, and one that never got a browser page as skipped', async () => {
    const throws: CheckSuite = { id: 'seo', version: '1', requires: ['http'], rules: [rule], onPage(_c, p) { if (p.url.endsWith('/b')) throw new Error('boom') } }
    const fine: CheckSuite = { id: 'links', version: '1', requires: ['http'], rules: [] }
    const browser: CheckSuite = { id: 'a11y', version: '1', requires: ['http', 'browser'], rules: [], onBrowserPage() {} }
    // The browser stage waits for room longer than the time budget lasts, so it never starts (however fast the crawl).
    const slowGate = async <T>(stage: () => Promise<T>) => { await new Promise((r) => setTimeout(r, 600)); return stage() }
    const r = await crawl(spec('/', {}, { seo: { enabled: true }, links: { enabled: true }, a11y: { enabled: true } }), deps({ suites: [throws, fine, browser], browserGate: slowGate, options: { retryDelayMs: 1, timeBudgetMs: 400, drainMs: 2000 } }))
    const by = Object.fromEntries(r.summary.suites.map((s) => [s.id, s]))
    expect(by.links).toEqual({ id: 'links', version: '1', requires: ['http'] })
    expect(by.a11y).toMatchObject({ complete: false, skipped: true })
    if (r.suiteErrors.some((e) => e.suite === 'seo')) expect(by.seo).toMatchObject({ complete: false })
    expect(by.seo!.skipped).toBeUndefined()
  }, 30_000)

  it('marks only the suite that threw', async () => {
    const throws: CheckSuite = { id: 'seo', version: '1', requires: ['http'], rules: [rule], onPage(_c, p) { if (p.url.endsWith('/b')) throw new Error('boom') } }
    const fine: CheckSuite = { id: 'links', version: '1', requires: ['http'], rules: [] }
    const r = await crawl(spec('/', {}, { seo: { enabled: true }, links: { enabled: true } }), deps({ suites: [throws, fine] }))
    expect(r.suiteErrors).toEqual([{ suite: 'seo', hook: 'onPage', url: `${origin}/b`, message: 'boom' }])
    expect(r.summary.suites).toEqual([{ id: 'seo', version: '1', requires: ['http'], complete: false }, { id: 'links', version: '1', requires: ['http'] }])
    expect(r.summary.status).toBe('completed')
  })
})

describe('one bad record costs that record, not the run (V2-COR-06)', () => {
  it('leaves out a finding the protocol refuses, notes it, and still finishes with a summary and the other findings', async () => {
    const long = `${origin}/q?x=${'a'.repeat(5000)}`
    const suite: CheckSuite = {
      id: 'seo', version: '1', requires: ['http'], rules: [rule],
      async onSite(ctx) {
        await ctx.emit({ rule_id: 'seo.test', url: long })
        await ctx.emit({ rule_id: 'seo.test', url: `${origin}/a` })
      },
    }
    const sink = new MemorySink()
    const r = await crawl(spec('/', {}, { seo: { enabled: true } }), { sink, throttle: new HostThrottle(), suites: [suite], options: { retryDelayMs: 1 } })
    expect(sink.of('summary')).toHaveLength(1)
    expect(sink.of('finding').map((f) => f.url)).toEqual([`${origin}/a`])
    expect(r.suiteErrors).toHaveLength(1)
    expect(r.suiteErrors[0]).toMatchObject({ suite: 'seo', hook: 'record' })
    // The suite's findings are no longer the whole picture.
    expect(r.summary.suites[0]).toMatchObject({ id: 'seo', complete: false })
  })

  it('does not crawl, check or record a URL too long to store', async () => {
    const long = `/long?x=${'b'.repeat(3000)}`
    const s2 = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page('Home', `<a href="${long}">long</a> <a href="/ok">ok</a>`)) })
    await new Promise<void>((r) => s2.listen(0, '127.0.0.1', r))
    const o2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`
    try {
      const sink = new MemorySink()
      const r = await crawl({ spec_version: 1, job_id: 'l', target: { start_url: `${o2}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 } }, { sink, throttle: new HostThrottle(), options: { retryDelayMs: 1 } })
      expect(sink.of('summary')).toHaveLength(1)
      expect(r.suiteErrors).toEqual([])
      expect(sink.of('page').map((p) => p.url)).toEqual([`${o2}/`, `${o2}/ok`])
      expect([...r.site!.links.keys()].some((u) => u.includes('long'))).toBe(false)
    } finally {
      await new Promise<void>((res) => s2.close(() => res()))
    }
  })
})

describe('a huge sitemap does not fill memory (C20 E0)', () => {
  it('keeps only as many sitemap entries as the crawl could use, and says the sitemap was read in part', async () => {
    const entries = 20_000
    const big = http.createServer((req, res) => {
      if (req.url === '/sitemap.xml') { res.writeHead(200, { 'content-type': 'application/xml' }); return res.end(`<urlset>${Array.from({ length: entries }, (_, i) => `<url><loc>http://${req.headers.host}/p/${i}</loc></url>`).join('')}</urlset>`) }
      if (req.url === '/robots.txt') { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'content-type': 'text/html' }); res.end(page('P', '<p>x</p>'))
    })
    await new Promise<void>((r) => big.listen(0, '127.0.0.1', r))
    const at = `http://127.0.0.1:${(big.address() as AddressInfo).port}`
    try {
      const r = await crawl({ spec_version: 1, job_id: 's', target: { start_url: `${at}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50, max_pages: 5 } }, { sink: new MemorySink(), throttle: new HostThrottle(), options: { retryDelayMs: 1 } })
      // 5,000 at least, never the 20,000 listed.
      expect(r.site!.edges.filter((e) => e.kind === 'sitemap')).toHaveLength(5000)
      expect(r.site!.sitemapTruncated).toBe(true)
      expect(r.summary.sitemap_truncated).toBe(true)
      expect(r.summary.pages.crawled).toBe(5)
      expect(r.summary).toMatchObject({ status: 'partial', stop_reason: 'page_limit' })
    } finally {
      await new Promise<void>((res) => big.close(() => res()))
    }
  }, 60_000)
})

describe('a hostile sitemap (V2-COR-14)', () => {
  const serve = async (handler: (url: string, host: string, res: http.ServerResponse) => boolean) => {
    const asked: string[] = []
    const s = http.createServer((req, res) => {
      const url = req.url ?? '/'
      asked.push(url)
      if (handler(url, req.headers.host ?? '', res)) return
      if (url === '/robots.txt') { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'content-type': 'text/html' }); res.end(page('P', '<p>x</p>'))
    })
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    return { at: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, asked, close: () => new Promise<void>((r) => s.close(() => r())) }
  }
  const run = (at: string, maxPages = 50) => crawl({ spec_version: 1, job_id: 'h', target: { start_url: `${at}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50, max_pages: maxPages } }, { sink: new MemorySink(), throttle: new HostThrottle(), options: { retryDelayMs: 1 } })

  it("reads an index's children only on the site's own origin, compared parsed, not by prefix", async () => {
    const srv = await serve((url, host, res) => {
      const xml = (body: string) => { res.writeHead(200, { 'content-type': 'application/xml' }); res.end(body); return true }
      if (url === '/sitemap.xml') {
        // Each hostile child starts with the site's origin as a string.
        const children = [`http://${host}/own.xml`, `http://${host}@evil.example/s.xml`, `http://${host}.evil.example/s.xml`, `http://${host}evil/s.xml`]
        return xml(`<sitemapindex>${children.map((c) => `<sitemap><loc>${c}</loc></sitemap>`).join('')}</sitemapindex>`)
      }
      if (url === '/own.xml') return xml(`<urlset><url><loc>http://${host}/listed</loc></url></urlset>`)
      return false
    })
    try {
      const r = await run(srv.at)
      expect(r.site!.sitemapUrls).toEqual([`${srv.at}/sitemap.xml`, `${srv.at}/own.xml`])
      expect(r.site!.edges.filter((e) => e.kind === 'sitemap').map((e) => e.to)).toEqual([`${srv.at}/listed`])
    } finally { await srv.close() }
  })

  it('does not read a sitemap, or an index child, that redirects to another origin', async () => {
    // Same scheme and host, another port: another origin. What it serves points back into the site
    // being scanned (off-origin entries were dropped already), so reading it would plant pages and sitemaps.
    let target = ''
    const elsewhere = await serve((url, _host, res) => {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(url === '/index.xml'
        ? `<sitemapindex><sitemap><loc>${target}/planted.xml</loc></sitemap></sitemapindex>`
        : `<urlset><url><loc>${target}/planted</loc></url></urlset>`)
      return true
    })
    const srv = await serve((url, host, res) => {
      const xml = (body: string) => { res.writeHead(200, { 'content-type': 'application/xml' }); res.end(body); return true }
      if (url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`Sitemap: http://${host}/moved.xml\n`); return true }
      if (url === '/sitemap.xml') return xml(`<sitemapindex><sitemap><loc>http://${host}/child.xml</loc></sitemap><sitemap><loc>http://${host}/own.xml</loc></sitemap></sitemapindex>`)
      if (url === '/moved.xml') { res.writeHead(301, { location: `${elsewhere.at}/index.xml` }); res.end(); return true }
      if (url === '/child.xml') { res.writeHead(302, { location: `${elsewhere.at}/s.xml` }); res.end(); return true }
      if (url === '/own.xml') return xml(`<urlset><url><loc>http://${host}/listed</loc></url></urlset>`)
      if (url === '/planted.xml') return xml(`<urlset><url><loc>http://${host}/planted-too</loc></url></urlset>`)
      return false
    })
    target = srv.at
    try {
      const r = await run(srv.at)
      expect(r.site!.edges.filter((e) => e.kind === 'sitemap').map((e) => e.to)).toEqual([`${srv.at}/listed`])
      expect(r.site!.sitemapUrls).toEqual([`${srv.at}/sitemap.xml`, `${srv.at}/moved.xml`, `${srv.at}/child.xml`, `${srv.at}/own.xml`])
      expect(srv.asked).not.toContain('/planted')
      expect(srv.asked).not.toContain('/planted.xml')
    } finally { await srv.close(); await elsewhere.close() }
  })

  it('gunzips a .xml.gz sitemap by its magic bytes', async () => {
    const srv = await serve((url, host, res) => {
      if (url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`Sitemap: http://${host}/sitemap.xml.gz\n`); return true }
      // Served as a file, not with Content-Encoding: the bytes on the wire are gzip.
      if (url === '/sitemap.xml.gz') { res.writeHead(200, { 'content-type': 'application/x-gzip' }); res.end(gzipSync(`<urlset><url><loc>http://${host}/from-gz</loc></url></urlset>`)); return true }
      if (url === '/sitemap.xml') { res.writeHead(404); res.end(); return true }
      return false
    })
    try {
      const r = await run(srv.at)
      expect(r.site!.edges.filter((e) => e.kind === 'sitemap').map((e) => e.to)).toEqual([`${srv.at}/from-gz`])
      expect(srv.asked).toContain('/from-gz')
    } finally { await srv.close() }
  })

  it('stops a gzipped sitemap at the decompressed size limit (a gzip bomb)', async () => {
    const entry = (host: string, i: number) => `<url><loc>http://${host}/b/${i}</loc></url>`
    let bomb: Buffer | null = null
    const srv = await serve((url, host, res) => {
      if (url === '/sitemap.xml') {
        // About 40 MB unzipped, well over the 10 MB limit, a few hundred KB on the wire.
        bomb ??= gzipSync(`<urlset>${entry(host, 0)}${entry(host, 1)}${' '.repeat(40 * 1024 * 1024)}${entry(host, 2)}</urlset>`)
        res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(bomb); return true
      }
      return false
    })
    try {
      const r = await run(srv.at)
      expect(bomb!.byteLength).toBeLessThan(1024 * 1024)
      // What came before the limit is read; what was past it is not.
      expect(r.site!.edges.filter((e) => e.kind === 'sitemap').map((e) => e.to)).toEqual([`${srv.at}/b/0`, `${srv.at}/b/1`])
    } finally { await srv.close() }
  }, 30_000)
})

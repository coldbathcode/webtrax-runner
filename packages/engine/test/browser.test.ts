// The browser stage: one Chromium load per selected page, through the egress
// proxy, handed to browser suites; metrics; and refusals recorded.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RuleMeta } from '@webtrax/protocol'
import { crawl, HostThrottle, MemorySink, WALL_LIMIT, type CheckSuite } from '../src'

let origin: string
let server: http.Server
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const page = (title: string, body: string) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><html lang="en"><title>${title}</title><body>${body}</body></html>`) }
    if (req.url === '/') return page('Home', '<a href="/b">b</a><a href="/a">a</a><a href="/c">c</a><img src="http://169.254.169.254/latest/meta-data/x" alt="">')
    if (req.url === '/a' || req.url === '/b' || req.url === '/c') return page(`Page ${req.url}`, '<h1>Hi</h1>')
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const rule: RuleMeta = { id: 'performance.seen', suite: 'performance', title: 'Seen', version: 1, severity: 'info', why: 'w', fix: 'f', docs_slug: 'x', tags: [] }

describe('browser stage', () => {
  it('loads the selected pages once each in Chromium and hands them to browser suites', async () => {
    const seen: { url: string; title: string; status: number | null }[] = []
    const suite: CheckSuite = {
      id: 'performance', version: '1', requires: ['http', 'browser'], rules: [rule], defaultSample: 3,
      async onBrowserPage(ctx, bp) {
        seen.push({ url: bp.url, title: await bp.page.title(), status: bp.status })
        await ctx.metric('load_ms', bp.loadMs, 'ms', bp.url)
      },
    }
    const sink = new MemorySink()
    const r = await crawl({ spec_version: 1, job_id: 'b', target: { start_url: `${origin}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { performance: { enabled: true } } },
      { sink, throttle: new HostThrottle(), suites: [suite] })
    expect(r.suiteErrors).toEqual([])
    expect(seen.map((s) => [s.url.replace(origin, ''), s.title, s.status])).toEqual([['/', 'Home', 200], ['/a', 'Page /a', 200], ['/b', 'Page /b', 200]])
    expect(sink.of('metric').map((m) => m.name)).toEqual(['load_ms', 'load_ms', 'load_ms'])
    expect(r.site!.browser!.pages).toBe(3)
    expect(r.site!.browser!.refused.map((x) => x.reason)).toContain('metadata')
    expect(r.summary.suites).toEqual([{ id: 'performance', version: '1', requires: ['http', 'browser'], pages: { desktop: 3 } }])
  }, 90_000)

  it('loads HTML pages that have no title, and never a file that is not HTML (V2-COR-13)', async () => {
    const own = http.createServer((req, res) => {
      if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<!doctype html><html lang="en"><title>Home</title><body><a href="/untitled">u</a><a href="/data.json">d</a></body></html>') }
      if (req.url === '/untitled') { res.writeHead(200, { 'content-type': 'application/xhtml+xml' }); return res.end('<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>No title here</p></body></html>') }
      if (req.url === '/data.json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}') }
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => own.listen(0, '127.0.0.1', r))
    const at = `http://127.0.0.1:${(own.address() as AddressInfo).port}`
    try {
      const seen: string[] = []
      const suite: CheckSuite = { id: 'a11y', version: '1', requires: ['http', 'browser'], rules: [], defaultSample: 10, onBrowserPage(_c, bp) { seen.push(bp.url.replace(at, '')) } }
      const r = await crawl({ spec_version: 1, job_id: 'u', target: { start_url: `${at}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { a11y: { enabled: true } } },
        { sink: new MemorySink(), throttle: new HostThrottle(), suites: [suite] })
      expect(r.suiteErrors).toEqual([])
      expect(seen.sort()).toEqual(['/', '/untitled'])
    } finally { await new Promise<void>((r) => own.close(() => r())) }
  }, 90_000)

  it('hands the start page to onHomePage: alone it loads that page only and keeps optional hooks out; with a suite it comes after the suite', async () => {
    const order: string[] = []
    const optional: CheckSuite = { id: 'ai_readiness', version: '1', requires: ['http'], rules: [], onBrowserPage(_c, bp) { order.push(`optional ${bp.url.replace(origin, '')}`) } }
    const spec = (suites: Record<string, { enabled: boolean }>) => ({ spec_version: 1 as const, job_id: 'o', target: { start_url: `${origin}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites })
    const alone = await crawl(spec({ ai_readiness: { enabled: true } }), { sink: new MemorySink(), throttle: new HostThrottle(), suites: [optional], onHomePage: async (bp) => { order.push(`home ${await bp.page.title()}`) } })
    expect(alone.suiteErrors).toEqual([])
    expect(alone.site!.browser!.pages).toBe(1)
    expect(order).toEqual(['home Home'])

    order.length = 0
    const browser: CheckSuite = { id: 'performance', version: '1', requires: ['http', 'browser'], rules: [rule], defaultSample: 2, selectPages: () => [`${origin}/a`, `${origin}/b`], onBrowserPage(_c, bp) { order.push(`suite ${bp.url.replace(origin, '')}`) } }
    const both = await crawl(spec({ performance: { enabled: true } }), { sink: new MemorySink(), throttle: new HostThrottle(), suites: [browser], onHomePage: () => { order.push('home'); throw new Error('camera jammed') } })
    // The start page is loaded first even though the suite did not pick it; a failing hook is recorded, not fatal.
    expect(order).toEqual(['home', 'suite /a', 'suite /b'])
    expect(both.site!.browser!.pages).toBe(3)
    expect(both.suiteErrors).toEqual([{ suite: 'engine', hook: 'onHomePage', url: `${origin}/`, message: 'camera jammed' }])
    expect(both.summary.status).toBe('completed')
  }, 120_000)

  it('loads each page once per profile: the phone is a small touch screen with Chrome for Android\'s name and ours, on a slower line', async () => {
    const seen: { profile: string; path: string; width: number; touch: boolean; ua: string; dpr: number }[] = []
    const everyDevice: CheckSuite = {
      id: 'performance', version: '1', requires: ['http', 'browser'], rules: [rule], defaultSample: 3, everyProfile: true,
      async onBrowserPage(ctx, bp) {
        const env = await bp.page.evaluate(() => ({ width: screen.width, touch: navigator.maxTouchPoints > 0, ua: navigator.userAgent, dpr: devicePixelRatio }))
        seen.push({ profile: bp.profile, path: bp.url.replace(origin, ''), ...env })
        await ctx.metric('load_ms', bp.loadMs, 'ms', bp.url)
        // The same problem on both devices, worse on the phone; and one only the phone has.
        await ctx.emit({ rule_id: rule.id, url: bp.url, severity: bp.profile === 'phone' ? 'high' : 'low', evidence: { as: bp.profile } })
        if (bp.profile === 'phone') await ctx.emit({ rule_id: rule.id, url: bp.url, evidence_key: 'phone-only', evidence: { only: true } })
      },
    }
    const firstOnly: CheckSuite = { id: 'a11y', version: '1', requires: ['http', 'browser'], rules: [], defaultSample: 3, onBrowserPage(_c, bp) { seen.push({ profile: `first-only ${bp.profile}`, path: bp.url.replace(origin, ''), width: 0, touch: false, ua: '', dpr: 0 }) } }
    const sink = new MemorySink()
    const r = await crawl({ spec_version: 1, job_id: 'p', target: { start_url: `${origin}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { performance: { enabled: true }, a11y: { enabled: true } }, browser: { profiles: ['desktop', 'phone'], extra_profile_pages: 2 } },
      { sink, throttle: new HostThrottle(), suites: [everyDevice, firstOnly] })
    expect(r.suiteErrors).toEqual([])
    const of = (p: string) => seen.filter((x) => x.profile === p)
    // Desktop: all three pages. Phone: the first two only (extra_profile_pages). The other suite sees desktop alone.
    expect(of('desktop').map((x) => x.path)).toEqual(['/', '/a', '/b'])
    expect(of('phone').map((x) => x.path)).toEqual(['/', '/a'])
    expect(of('first-only desktop')).toHaveLength(3)
    expect(of('first-only phone')).toHaveLength(0)
    expect(of('desktop')[0]).toMatchObject({ width: 1350, touch: false, dpr: 1 })
    expect(of('desktop')[0]!.ua).toContain('WebtraxBot/1.0')
    expect(of('phone')[0]).toMatchObject({ width: 412, touch: true, dpr: 2.625 })
    expect(of('phone')[0]!.ua).toMatch(/^Mozilla\/5\.0 \(Linux; Android 10; K\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.0\.0\.0 Mobile Safari\/537\.36 \(compatible; WebtraxBot\/1\.0; \+https:\/\/webtrax\.dev\/bot\)$/)
    expect(r.site!.browser).toMatchObject({ pages: 5, profiles: ['desktop', 'phone'] })
    // Metrics say which profile measured them.
    expect(sink.of('metric').map((m) => `${m.profile} ${m.device} ${m.url.replace(origin, '')}`)).toEqual(['desktop desktop /', 'desktop desktop /a', 'desktop desktop /b', 'phone mobile /', 'phone mobile /a'])
    // One finding per problem, whatever the number of profiles: the worst severity, and where it was seen.
    const at = (path: string) => r.findings.filter((f) => f.url === `${origin}${path}`).map((f) => [f.severity, f.evidence])
    expect(at('/')).toEqual([['high', { as: 'phone', profiles: ['desktop', 'phone'], severity_by_profile: { desktop: 'low', phone: 'high' } }], ['info', { only: true, profiles: ['phone'], severity_by_profile: { phone: 'info' } }]])
    expect(at('/b')).toEqual([['low', { as: 'desktop', profiles: ['desktop'], severity_by_profile: { desktop: 'low' } }]])
    // The pages each suite looked at, per profile: what Health Score v2 judges it against.
    expect(r.summary.suites.map((x) => [x.id, x.pages])).toEqual([['performance', { desktop: 3, phone: 2 }], ['a11y', { desktop: 3 }]])
    expect(r.summary.findings).toMatchObject({ high: 2, low: 1, info: 2 })
    expect(new Set(sink.of('finding').map((f) => f.fingerprint)).size).toBe(sink.of('finding').length)
  }, 120_000)

  it('the phone\'s line is slower: a page with a 60 kB image loads later as a phone than as a desktop, and never faster than the line allows', async () => {
    const big = http.createServer((req, res) => {
      if (req.url === '/big.bin') { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); return res.end(Buffer.alloc(60_000, 1)) }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<!doctype html><html lang="en"><title>Heavy</title><body><h1>Heavy</h1><img src="/big.bin" alt="" width="10" height="10"></body></html>')
    })
    await new Promise<void>((r) => big.listen(0, '127.0.0.1', r))
    const at = `http://127.0.0.1:${(big.address() as AddressInfo).port}`
    const loads: Record<string, number[]> = { desktop: [], phone: [] }
    const timing: CheckSuite = { id: 'performance', version: '1', requires: ['http', 'browser'], rules: [], defaultSample: 1, everyProfile: true, onBrowserPage(_c, bp) { loads[bp.profile]!.push(bp.loadMs) } }
    try {
      for (let i = 0; i < 3; i++) {
        await crawl({ spec_version: 1, job_id: `s${i}`, target: { start_url: `${at}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { performance: { enabled: true } }, browser: { profiles: ['desktop', 'phone'] } },
          { sink: new MemorySink(), throttle: new HostThrottle(), suites: [timing] })
      }
    } finally {
      await new Promise<void>((r) => big.close(() => r()))
    }
    // 60 kB at 1.6 Mbit/s is 300 ms on its own, before the line's delay.
    expect(loads.desktop).toHaveLength(3)
    // What the shaped line guarantees is a floor for the phone, every time. Against the desktop the middle
    // run is compared: on a busy machine one desktop load can stall for a second, which says nothing about the line.
    const middle = (list: number[]) => [...list].sort((x, y) => x - y)[1]!
    expect(Math.min(...loads.phone!)).toBeGreaterThan(300)
    expect(middle(loads.phone!)).toBeGreaterThan(middle(loads.desktop!))
  }, 120_000)

  it('waits for the caller\'s gate before opening a browser, so several crawls can share a few browsers', async () => {
    const events: string[] = []
    const suite: CheckSuite = { id: 'performance', version: '1', requires: ['http', 'browser'], rules: [rule], defaultSample: 1, onBrowserPage() { events.push('page') } }
    let open = 0
    let peak = 0
    // One browser stage at a time, however many crawls run.
    let tail: Promise<unknown> = Promise.resolve()
    const gate = <T,>(stage: () => Promise<T>): Promise<T> => {
      const run = tail.then(async () => { open += 1; peak = Math.max(peak, open); events.push('enter'); try { return await stage() } finally { open -= 1; events.push('leave') } })
      tail = run.catch(() => {})
      return run
    }
    const one = (id: string) => crawl({ spec_version: 1, job_id: id, target: { start_url: `${origin}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { performance: { enabled: true } } },
      { sink: new MemorySink(), throttle: new HostThrottle(), suites: [suite], browserGate: gate })
    const results = await Promise.all([one('g1'), one('g2'), one('g3')])
    expect(results.map((r) => r.site!.browser!.pages)).toEqual([1, 1, 1])
    expect(peak).toBe(1)
    expect(events).toEqual(['enter', 'page', 'leave', 'enter', 'page', 'leave', 'enter', 'page', 'leave'])
  }, 120_000)

  it('does not start a browser when no browser suite runs', async () => {
    const r = await crawl({ spec_version: 1, job_id: 'h', target: { start_url: `${origin}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 } }, { sink: new MemorySink(), throttle: new HostThrottle() })
    expect(r.site!.browser).toBeUndefined()
  })
})

describe('traces (C20 E5)', () => {
  let site: string
  let traced: http.Server
  beforeAll(async () => {
    // Chromium ignores large images with almost no content when it picks the LCP, so this one has some.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400">${Array.from({ length: 150 }, (_, i) => `<rect x="${(i * 37) % 600}" y="${(i * 53) % 400}" width="40" height="30" fill="#${((i * 2654435761) >>> 8 & 0xffffff).toString(16).padStart(6, '0')}"/>`).join('')}</svg>`
    traced = http.createServer((req, res) => {
      if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><html lang="en"><head><title>T</title><link rel="stylesheet" href="/site.css?token=abc"><script src="/app.js"></script></head><body><img id="hero" class="wide lead third" src="/hero.svg" width="600" height="400" alt=""><img src="/missing.png" alt=""><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt=""></body></html>') }
      if (req.url === '/site.css?token=abc') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end('body{margin:0}') }
      if (req.url === '/app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('console.error("boom " + "x".repeat(600)); setTimeout(() => { throw new Error("uncaught thing") }, 0)') }
      if (req.url === '/hero.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(svg) }
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => traced.listen(0, '127.0.0.1', r))
    site = `http://127.0.0.1:${(traced.address() as AddressInfo).port}`
  })
  afterAll(() => new Promise<void>((r) => traced.close(() => r())))
  const suite: CheckSuite = { id: 'performance', version: '1', requires: ['http', 'browser'], rules: [rule], defaultSample: 1, async onBrowserPage(_c, bp) {
    // Wait until the hero image is the LCP (a loaded machine paints it late), then a little longer.
    await bp.page.waitForFunction(() => new Promise<boolean>((resolve) => {
      new PerformanceObserver((list) => { if (list.getEntries().some((e) => (e as unknown as { url?: string }).url?.endsWith('/hero.svg'))) resolve(true) }).observe({ type: 'largest-contentful-paint', buffered: true })
      setTimeout(() => resolve(false), 250)
    }), undefined, { timeout: 30_000, polling: 300 }).catch(() => {})
    await bp.page.waitForTimeout(300)
  } }
  const spec = () => ({ spec_version: 1 as const, job_id: 't', target: { start_url: `${site}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50, max_pages: 1 }, suites: { performance: { enabled: true } } })

  it('records each request with its timing and size, what blocked rendering, the LCP, and what went wrong; never a body or a header', async () => {
    const r = await crawl(spec(), { sink: new MemorySink(), throttle: new HostThrottle(), suites: [suite] })
    expect(r.suiteErrors).toEqual([])
    const [trace] = r.site!.traces!
    expect(r.site!.traces).toHaveLength(1)
    expect(trace).toMatchObject({ url: `${site}/`, profile: 'desktop', status: 200 })
    const by = (end: string) => trace!.requests.find((q) => q.url.endsWith(end))!
    expect(trace!.requests[0]).toMatchObject({ type: 'document', status: 200, start: 0, third_party: false, method: 'GET' })
    expect(by('/site.css?token=abc')).toMatchObject({ type: 'stylesheet', status: 200, blocking: true })
    expect(by('/app.js')).toMatchObject({ type: 'script', status: 200, blocking: true })
    expect(by('/hero.svg')).toMatchObject({ type: 'image', status: 200, lcp: true })
    expect(by('/hero.svg').blocking).toBeUndefined()
    expect(by('/missing.png')).toMatchObject({ type: 'image', status: 404 })
    // A data: URL is content: only its kind is kept.
    expect(trace!.requests.some((q) => q.url.includes('R0lGOD'))).toBe(false)
    for (const q of trace!.requests.filter((x) => x.status === 200)) { expect(q.duration).toBeGreaterThanOrEqual(0); expect(q.wait).toBeGreaterThanOrEqual(0); expect(q.bytes).toBeGreaterThan(0) }
    for (let k = 1; k < trace!.requests.length; k++) expect(trace!.requests[k]!.start).toBeGreaterThanOrEqual(trace!.requests[k - 1]!.start)
    expect(trace!.requests_total).toBe(trace!.requests.length)
    expect(trace!.lcp).toMatchObject({ element: 'img#hero.wide.lead', url: `${site}/hero.svg` })
    expect(trace!.lcp!.ms).toBeGreaterThan(0)
    expect(trace!.console.some((m) => m.startsWith('boom '))).toBe(true)
    for (const m of trace!.console) expect(m.length).toBeLessThanOrEqual(300)
    expect(trace!.errors).toEqual(['uncaught thing'])
    expect(Object.keys(trace!.requests[0]!).sort()).toEqual(['bytes', 'duration', 'method', 'start', 'status', 'third_party', 'type', 'url', 'wait'])
  }, 90_000)

  it('is off when asked', async () => {
    const r = await crawl(spec(), { sink: new MemorySink(), throttle: new HostThrottle(), suites: [suite], options: { traces: false } })
    expect(r.site!.browser!.pages).toBe(1)
    expect(r.site!.traces).toBeUndefined()
  }, 90_000)
})

describe('browser stage with auth headers (a protected preview)', () => {
  it('loads protected pages with them, and sends them to no other origin', async () => {
    const thirdParty: (string | undefined)[] = []
    // Another origin (another port): a third party as far as origins go.
    const other = http.createServer((req, res) => {
      thirdParty.push(req.headers['x-vercel-protection-bypass'] as string | undefined)
      res.writeHead(200, { 'content-type': 'image/gif' }).end(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'))
    })
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r))
    const otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}`
    let port = 0
    const locked = http.createServer((req, res) => {
      if (req.headers['x-vercel-protection-bypass'] !== 'k3y') { res.writeHead(401, { 'content-type': 'text/html' }).end('<!doctype html><title>Locked</title>'); return }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(`<!doctype html><html lang="en"><title>Open</title><body><img src="${otherOrigin}/pixel.gif" alt=""></body></html>`)
    })
    await new Promise<void>((r) => locked.listen(0, '127.0.0.1', r))
    port = (locked.address() as AddressInfo).port
    try {
      const seen: { title: string; status: number | null }[] = []
      const suite: CheckSuite = {
        id: 'performance', version: '1', requires: ['http', 'browser'], rules: [rule], defaultSample: 1,
        async onBrowserPage(_ctx, bp) { seen.push({ title: await bp.page.title(), status: bp.status }) },
      }
      await crawl({ spec_version: 1, job_id: 'p', target: { start_url: `http://127.0.0.1:${port}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { performance: { enabled: true } }, auth: { headers: { 'x-vercel-protection-bypass': 'k3y' } } },
        { sink: new MemorySink(), throttle: new HostThrottle(), suites: [suite] })
      expect(seen).toEqual([{ title: 'Open', status: 200 }])
      expect(thirdParty.length).toBeGreaterThan(0)
      expect(thirdParty.every((v) => v === undefined)).toBe(true)
    } finally {
      await new Promise<void>((r) => locked.close(() => r()))
      await new Promise<void>((r) => other.close(() => r()))
    }
  }, 90_000)
})

describe('browser stage behind a firewall that challenges the browser', () => {
  // A throttle whose pauses pass at once: a wall's pause is 15 s and more.
  const quickThrottle = () => { let t = 0; return new HostThrottle({ now: () => t, sleep: async (ms) => { t += ms } }) }
  const challenge = (res: http.ServerResponse) => {
    res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge', server: 'cloudflare' })
    res.end('<!doctype html><html lang="en"><title>Just a moment...</title><body>Checking your browser</body></html>')
  }
  const serveSite = async (walled: (path: string) => boolean) => {
    const loads: string[] = []
    const s = http.createServer((req, res) => {
      // The HTTP stage gets the pages; a browser's page load (sec-fetch-mode: navigate) may get the challenge.
      if (req.headers['sec-fetch-mode'] === 'navigate') {
        loads.push(req.url!)
        if (walled(req.url!)) return challenge(res)
      }
      const page = (title: string, body: string) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><html lang="en"><title>${title}</title><body>${body}</body></html>`) }
      if (req.url === '/') return page('Home', '<a href="/a">a</a><a href="/b">b</a><a href="/c">c</a>')
      if (req.url === '/a' || req.url === '/b' || req.url === '/c') return page(`Page ${req.url}`, '<h1>Hi</h1>')
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    return { origin: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, loads, close: () => new Promise<void>((r) => s.close(() => r())) }
  }
  const suite = (seen: string[]): CheckSuite => ({
    id: 'performance', version: '1', requires: ['http', 'browser'], rules: [rule], defaultSample: 10,
    async onBrowserPage(ctx, bp) {
      seen.push(await bp.page.title())
      await ctx.emit({ rule_id: rule.id, url: bp.url, evidence: {} })
    },
  })
  const spec = (origin: string) => ({ spec_version: 1 as const, job_id: 'w', target: { start_url: `${origin}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { performance: { enabled: true } } })

  it('measures nothing on a challenge: no suite sees it, it is not reached, and the wall is reported', async () => {
    const site = await serveSite((path) => path === '/a')
    try {
      const seen: string[] = []
      const r = await crawl(spec(site.origin), { sink: new MemorySink(), throttle: quickThrottle(), suites: [suite(seen)] })
      expect(seen).toEqual(['Home', 'Page /b', 'Page /c'])
      expect(r.findings.map((f) => (f.url ?? '').replace(site.origin, ''))).toEqual(['/', '/b', '/c'])
      expect(r.reached.bySuite.performance!.map((u) => u.replace(site.origin, '')).sort()).toEqual(['/', '/b', '/c'])
      expect(r.site!.browser!.pages).toBe(3)
      expect(r.summary.suites[0]!.pages).toEqual({ desktop: 3 })
      // One wall: reported (the report's caveat points to the firewall pass), and the run goes on.
      expect(r.summary.walls).toEqual([{ host: new URL(site.origin).host, by: 'Cloudflare', origin: true, walls: 1, skipped: 0 }])
      expect(r.summary.status).toBe('completed')
    } finally {
      await site.close()
    }
  }, 90_000)

  it('stops at the third wall: partial and blocked, the suite skipped, no thumbnail of a challenge, and nothing more loaded', async () => {
    const site = await serveSite(() => true)
    try {
      const seen: string[] = []
      let home = 0
      const r = await crawl(spec(site.origin), { sink: new MemorySink(), throttle: quickThrottle(), suites: [suite(seen)], onHomePage: () => { home += 1 } })
      expect(seen).toEqual([])
      expect(home).toBe(0)
      expect(site.loads).toHaveLength(WALL_LIMIT)
      expect(r.summary).toMatchObject({ status: 'partial', stop_reason: 'blocked' })
      expect(r.summary.walls).toEqual([expect.objectContaining({ by: 'Cloudflare', origin: true, walls: WALL_LIMIT })])
      expect(r.summary.suites[0]).toMatchObject({ id: 'performance', skipped: true })
      expect(r.findings).toEqual([])
    } finally {
      await site.close()
    }
  }, 90_000)
})

describe('browser stage in other engines (C06.10 slice d)', () => {
  it('loads each page in WebKit and Firefox too, at each profile\'s size, with that browser\'s name and ours', async () => {
    const seen: { profile: string; ua: string; width: number; title: string }[] = []
    const everyEngine: CheckSuite = {
      id: 'performance', version: '1', requires: ['http', 'browser'], rules: [rule], defaultSample: 1, everyProfile: true,
      async onBrowserPage(_ctx, bp) {
        seen.push({ profile: bp.profile, title: await bp.page.title(), ...(await bp.page.evaluate(() => ({ ua: navigator.userAgent, width: screen.width }))) })
      },
    }
    const r = await crawl({ spec_version: 1, job_id: 'e', target: { start_url: `${origin}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { performance: { enabled: true } }, browser: { profiles: ['desktop', 'webkit-desktop', 'webkit-phone', 'firefox-desktop'] } },
      { sink: new MemorySink(), throttle: new HostThrottle(), suites: [everyEngine], options: { traces: false, renderedLinks: false } })
    expect(r.suiteErrors).toEqual([])
    const by = Object.fromEntries(seen.map((s) => [s.profile, s]))
    expect(Object.keys(by)).toEqual(['desktop', 'webkit-desktop', 'webkit-phone', 'firefox-desktop'])
    for (const s of seen) expect(s.title).toBe('Home')
    expect(by['webkit-desktop']!.ua).toMatch(/Version\/\d+\.\d+ Safari\/605\.1\.15 \(compatible; WebtraxBot\/1\.0; \+https:\/\/webtrax\.dev\/bot\)$/)
    expect(by['webkit-phone']!.ua).toMatch(/^Mozilla\/5\.0 \(iPhone; .* Mobile\/15E148 Safari\/604\.1 \(compatible; WebtraxBot\//)
    expect(by['firefox-desktop']!.ua).toMatch(/^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64; rv:\d+\.0\) Gecko\/20100101 Firefox\/\d+\.0 \(compatible; WebtraxBot\//)
    expect(by['webkit-phone']!.width).toBe(393)
    expect(by['firefox-desktop']!.width).toBe(1350)
    expect(r.summary.suites[0]!.pages).toEqual({ desktop: 1, 'webkit-desktop': 1, 'webkit-phone': 1, 'firefox-desktop': 1 })
  }, 120_000)

  it('a later engine that will not launch costs that profile only, and leaves the suites incomplete', async () => {
    const seen: string[] = []
    const suite: CheckSuite = { id: 'performance', version: '1', requires: ['http', 'browser'], rules: [rule], defaultSample: 1, everyProfile: true, onBrowserPage(_c, bp) { seen.push(bp.profile) } }
    // Firefox looked for where it is not.
    const { firefox } = await import('playwright-core')
    const real = firefox.launch.bind(firefox)
    firefox.launch = async () => { throw new Error('Executable doesn\'t exist') }
    try {
      const r = await crawl({ spec_version: 1, job_id: 'f', target: { start_url: `${origin}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { performance: { enabled: true } }, browser: { profiles: ['desktop', 'firefox-desktop', 'webkit-desktop'] } },
        { sink: new MemorySink(), throttle: new HostThrottle(), suites: [suite], options: { traces: false, renderedLinks: false } })
      expect(seen).toEqual(['desktop', 'webkit-desktop'])
      expect(r.suiteErrors).toEqual([expect.objectContaining({ suite: 'performance', hook: 'browser', message: expect.stringContaining('npx playwright@1.65.1 install firefox') })])
      expect(r.summary.suites[0]).toMatchObject({ complete: false })
    } finally {
      firefox.launch = real
    }
  }, 120_000)
})

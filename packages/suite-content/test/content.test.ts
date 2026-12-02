import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { crawl, HostThrottle, MemorySink, parseHtml } from '@webtrax/engine'
import { CONTENT_RULES, contentSuite, copyrightYear, DUPLICATE_MAX_BITS, findPlaceholders, GROUP_BUCKET_MAX, findTerms, groupDuplicates, readDictionary, simhash, updatedDate, visibleText, wordCount, type Fingerprint } from '../src'

const doc = (body: string) => parseHtml(`<!doctype html><html lang="en"><head><title>T</title></head><body>${body}</body></html>`, 'https://site.example/').$
const kinds = (text: string) => findPlaceholders(text).map((p) => p.kind)

describe('visible text', () => {
  it('keeps blocks apart, words in links apart, and leaves out code and anything that is not prose', () => {
    const $ = doc('<nav><a href="/">Home</a><a href="/a">About</a></nav><main><h1>Title</h1><p>Click <a href="/x">here</a> to read.</p><pre>{{ user }}</pre><p>Use <code>undefined</code> with care.</p><script>var x = "lorem ipsum"</script></main><footer>© 2020 Us</footer>')
    expect(visibleText($)).toBe('Home About\nTitle\nClick here to read.\nUse with care.\n© 2020 Us')
    expect(visibleText($, true)).toBe('Title\nClick here to read.\nUse with care.')
    expect(wordCount('It’s a well-made page, no. 1 in 2026.')).toBe(8)
  })

  it('keeps a form that wraps the whole page (ASP.NET WebForms), and still leaves out a form beside the content (V2-COR-16)', () => {
    const body = '<h1>Opening hours</h1><p>We are open from nine until five on weekdays and from ten until four on Saturdays.</p>'
    const webforms = doc(`<form id="aspnetForm" method="post"><input type="hidden" name="__VIEWSTATE" value="x"><div class="nav"><a href="/">Home</a></div>${body}<footer>© Us</footer></form>`)
    expect(visibleText(webforms, true)).toBe('Home\nOpening hours\nWe are open from nine until five on weekdays and from ten until four on Saturdays.')
    const beside = doc(`<main>${body}<form><label>Email</label><input name="e"><button>Join our newsletter</button></form></main>`)
    expect(visibleText(beside, true)).toBe('Opening hours\nWe are open from nine until five on weekdays and from ten until four on Saturdays.')
  })

})

describe('placeholder text', () => {
  it('finds filler, editor prompts, insert markers, unrendered template tags and values that printed as nothing', () => {
    expect(kinds('Lorem ipsum dolor sit amet')).toEqual(['lorem_ipsum'])
    expect(kinds('Click here to edit')).toEqual(['editor_prompt'])
    expect(kinds('Your title goes here')).toEqual(['editor_prompt'])
    expect(kinds('Contact [insert phone number] today')).toEqual(['insert_marker'])
    expect(kinds('Hello {{ user.first_name }}, welcome')).toEqual(['template_tag'])
    expect(kinds('{% if cart %}Your cart{% endif %}')).toEqual(['template_tag'])
    expect(kinds('Total: ${total}')).toEqual(['template_tag'])
    expect(kinds('undefined')).toEqual(['empty_value'])
    expect(kinds('Price: $NaN')).toEqual(['empty_value'])
    expect(kinds('NaN reviews')).toEqual(['empty_value'])
    expect(kinds('Name: undefined')).toEqual(['empty_value'])
    expect(kinds('Welcome [object Object]')).toEqual(['empty_value'])
    // The quote is the match with 30 characters either side.
    expect(findPlaceholders(`${'Before. '.repeat(10)}Then lorem ipsum dolor sit amet, and a long line after it that goes on.`)[0]!.quote).toBe('… Before. Before. Before. Then lorem ipsum dolor sit amet, and a long line aft…')
    // On a page about code a lone value is a heading or a table cell; beside a price it is still a bug.
    expect(findPlaceholders('NaN\nundefined\nPrice: $NaN', { loneValues: false }).map((p) => p.quote)).toEqual(['Price: $NaN'])
    expect(findPlaceholders('NaN\nnull', { loneValues: false })).toEqual([])
    // One of each kind per page, however often it repeats.
    expect(kinds('lorem ipsum\nLorem ipsum again\nundefined\nnull')).toEqual(['lorem_ipsum', 'empty_value'])
  })

  it('leaves ordinary prose alone', () => {
    for (const fine of [
      'The value is undefined behaviour in C.', 'We return null when nothing matches.', 'NaN stands for not a number.', 'Add it to your TODO list.', 'Prices from $5 to $50.',
      'Use double braces {{ like this in Handlebars.', 'See [1] and [note] below.', 'Click here to read more.', 'Insert the card and press OK.', 'Your content is yours.',
      'Results: 12 items', 'Save 50% today', 'A JSON object { "a": 1 }',
      'We check for placeholder text, lorem ipsum, stale copyright dates and empty pages.', 'A page builder that still shows "Click here to edit" in a heading tells every visitor the page was never finished.',
    ]) expect(kinds(fine), fine).toEqual([])
  })
})

describe('copyright year', () => {
  it('reads the latest year of a notice, in its usual forms', () => {
    expect(copyrightYear('© 2019 Shop Ltd')).toEqual({ year: 2019, quote: '© 2019' })
    expect(copyrightYear('Copyright © 2015-2021 Shop')!.year).toBe(2021)
    expect(copyrightYear('(c) 2018–24 Shop')!.year).toBe(2024)
    expect(copyrightYear('Copyright 2020 to 2023, Shop')!.year).toBe(2023)
    expect(copyrightYear('© Shop Ltd 2022. All rights reserved')!.year).toBe(2022)
    expect(copyrightYear('© 2020 A\n© 2026 B')!.year).toBe(2026)
    expect(copyrightYear('Founded in 1999. Call 2020 555 0100.')).toBeNull()
    expect(copyrightYear('© Shop Ltd')).toBeNull()
    // A sentence about copyright is not a notice (this was the suite's own help text, on its docs page).
    expect(copyrightYear('Update the year, or print the current year from your template so it never falls behind (for example "© 2019 to this year"), then deploy.')).toBeNull()
  })
})

describe('the site\'s own list of terms', () => {
  it('reads strings and {term, use}, and drops what is too short, too long or repeated', () => {
    expect(readDictionary({ dictionary: ['Acme Classic', { term: ' free   forever ', use: 'free plan' }, 'x', 'acme classic', 42, { term: 'y'.repeat(81) }] }))
      .toEqual([{ term: 'Acme Classic' }, { term: 'free forever', use: 'free plan' }])
    expect(readDictionary({})).toEqual([])
    expect(readDictionary({ dictionary: 'nope' })).toEqual([])
  })

  it('finds whole words in any case, across line breaks in spacing, and counts them', () => {
    const terms = readDictionary({ dictionary: [{ term: 'Acme Classic', use: 'Acme One' }, 'C++ (beta)', 'pro'] })
    const found = findTerms('Buy ACME  classic today.\nAcme Classic is great. Acme Classics are not.\nWe love C++ (beta) and professionals, the Pro plan.', terms)
    expect(found).toEqual([
      { term: 'Acme Classic', use: 'Acme One', quote: 'Buy ACME  classic today.', count: 2 },
      { term: 'C++ (beta)', quote: 'We love C++ (beta) and professionals, the Pro pl…', count: 1 },
      { term: 'pro', quote: '…(beta) and professionals, the Pro plan.', count: 1 },
    ])
    expect(findTerms('Nothing here', terms)).toEqual([])
  })
})

describe('last updated dates', () => {
  it('reads the usual forms and keeps the newest', () => {
    expect(updatedDate('Last updated 3 March 2023')).toEqual({ year: 2023, month: 3, quote: 'Last updated 3 March 2023' })
    expect(updatedDate('Updated: March 2023')).toMatchObject({ year: 2023, month: 3 })
    expect(updatedDate('Last reviewed on Sept. 3rd, 2024')).toMatchObject({ year: 2024, month: 9 })
    expect(updatedDate('Prices as of 2022-11-30')).toMatchObject({ year: 2022, month: 11 })
    expect(updatedDate('Last modified: Jan 2021\nLast updated December 12, 2025')).toMatchObject({ year: 2025, month: 12 })
    for (const none of ['Founded in March 2019', 'Updated daily', 'Our March 2023 release', 'As of now, 2023 looks good', 'Last updated 2023-13-01']) expect(updatedDate(none), none).toBeNull()
  })
})

describe('alike texts', () => {
  const bits = (a: bigint, b: bigint) => (a ^ b).toString(2).replace(/0/g, '').length
  const base = Array.from({ length: 120 }, (_, i) => `word${i % 37} thing${i} other${(i * 7) % 11}`).join(' ')
  it('gives the same text the same fingerprint, a small edit a near one, another text a far one', () => {
    expect(simhash(base)).toBe(simhash(base.toUpperCase().replace(/ /g, '  ')))
    expect(bits(simhash(base), simhash(`${base} and one more sentence here`))).toBeLessThanOrEqual(3)
    const other = Array.from({ length: 120 }, (_, i) => `apple${i} pear${i % 5} plum${(i * 3) % 13}`).join(' ')
    expect(bits(simhash(base), simhash(other))).toBeGreaterThan(12)
  })
})

describe('grouping alike pages', () => {
  // A seeded generator, so a failure can be replayed.
  const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32 }
  const u64 = (r: () => number) => (BigInt(Math.floor(r() * 2 ** 32)) << 32n) | BigInt(Math.floor(r() * 2 ** 32))
  const flip = (h: bigint, r: () => number, n: number) => { for (let i = 0; i < n; i++) h ^= 1n << BigInt(Math.floor(r() * 64)); return h }
  /** Pages in families: each family has copies of one text with a few bits flipped and lengths that vary, so some copies fall just outside a group. */
  const fixture = (n: number, seed: number): Fingerprint[] => {
    const r = rng(seed)
    const out: Fingerprint[] = []
    while (out.length < n) {
      const hash = u64(r)
      const words = 80 + Math.floor(r() * 2000)
      const copies = Math.floor(r() * 6)
      for (let c = 0; c <= copies && out.length < n; c++) {
        out.push({ url: `https://site.example/p/${Math.floor(r() * 1e9).toString(36)}-${out.length}`, hash: c ? flip(hash, r, Math.floor(r() * 6)) : hash, words: c ? Math.max(80, Math.round(words * (0.7 + r() * 0.5))) : words })
      }
    }
    return out
  }
  /** The grouping as it was before V2-COR-15: every page against every group. */
  const naive = (texts: Fingerprint[]) => {
    const bits = (a: bigint, b: bigint) => [...(a ^ b).toString(2)].filter((c) => c === '1').length
    const groups: Fingerprint[][] = []
    for (const p of [...texts].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0))) {
      const g = groups.find((x) => bits(x[0]!.hash, p.hash) <= DUPLICATE_MAX_BITS && Math.min(x[0]!.words, p.words) / Math.max(x[0]!.words, p.words) >= 0.8)
      if (g) g.push(p)
      else groups.push([p])
    }
    return groups
  }
  const urls = (gs: Fingerprint[][]) => gs.map((g) => g.map((p) => p.url))

  it('gives exactly the groups that comparing every page with every group gives', async () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const texts = fixture(600, seed)
      const groups = await groupDuplicates(texts)
      expect(urls(groups), `seed ${seed}`).toEqual(urls(naive(texts)))
      expect(groups.some((g) => g.length > 1)).toBe(true)
    }
    // Hashes 3 bits apart in three different bands still meet in the fourth; 4 bits apart do not group.
    const one = { url: 'https://a.example/1', hash: 0n, words: 100 }
    expect(urls(await groupDuplicates([one, { url: 'https://a.example/2', hash: (1n << 0n) | (1n << 16n) | (1n << 32n), words: 100 }]))).toHaveLength(1)
    expect(urls(await groupDuplicates([one, { url: 'https://a.example/2', hash: (1n << 0n) | (1n << 16n) | (1n << 32n) | (1n << 48n), words: 100 }]))).toHaveLength(2)
    // Pages of no words never match each other, as before (0 / 0 is NaN).
    const empty = [{ url: 'https://a.example/3', hash: 0n, words: 0 }, { url: 'https://a.example/4', hash: 0n, words: 0 }]
    expect(urls(await groupDuplicates(empty))).toEqual(urls(naive(empty)))
    expect(urls(await groupDuplicates(empty))).toHaveLength(2)
  }, 30_000)

  it('groups 20,000 pages in well under 10 seconds (V2-COR-15)', async () => {
    const texts = fixture(20_000, 42)
    const started = performance.now()
    const groups = await groupDuplicates(texts)
    expect(performance.now() - started).toBeLessThan(10_000)
    expect(groups.reduce((n, g) => n + g.length, 0)).toBe(20_000)
  }, 30_000)

  /** n first pages that all share band 0 (the top 16 bits) and are random elsewhere, each with up to 5 near copies. */
  const crowded = (n: number, seed: number): Fingerprint[] =>
    fixture(n, seed).map((p) => ({ ...p, hash: p.hash & 0xffff_ffff_ffffn }))

  it('gives exactly the same groups while one band is shared by fewer than GROUP_BUCKET_MAX groups', async () => {
    const texts = crowded(850, 3)
    const groups = await groupDuplicates(texts)
    expect(groups.length).toBeGreaterThan(GROUP_BUCKET_MAX / 2)
    expect(groups.length).toBeLessThan(GROUP_BUCKET_MAX)
    expect(urls(groups)).toEqual(urls(naive(texts)))
  }, 30_000)

  it('bounds the work when a site crafts thousands of groups into one band (issue #29)', async () => {
    // 32,768 pages that all share band 0 and are random elsewhere, so nearly each is a group of its own: comparing each page
    // with the whole bucket would be about 5 × 10^8 comparisons (37 s in the #28 review); with the cap it is 512 per page.
    const r = rng(29)
    const texts: Fingerprint[] = Array.from({ length: 32_768 }, (_, i) => ({ url: `https://evil.example/${i.toString().padStart(6, '0')}`, hash: u64(r) & 0xffff_ffff_ffffn, words: 100 }))
    let beats = 0
    let gap = 0
    let last = performance.now()
    const heartbeat = setInterval(() => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; beats++ }, 5)
    const started = performance.now()
    try {
      const groups = await groupDuplicates(texts)
      expect(groups.reduce((n, g) => n + g.length, 0)).toBe(32_768)
      expect(groups.length).toBeGreaterThan(32_700)
    } finally {
      clearInterval(heartbeat)
    }
    expect(performance.now() - started).toBeLessThan(10_000)
    expect(beats).toBeGreaterThan(0)
    expect(gap).toBeLessThan(1_000)
  }, 60_000)

  it('still finds an exact copy of a group whose four bands are all full', async () => {
    // Every 16-bit band is one of the 16 values whose nibbles are all 0 or all 1, so any two of these hashes are 4 or
    // more bits apart and every page is a group of its own. Multiplying by an odd number spreads them over every band.
    const nib = Array.from({ length: 16 }, (_, v) => BigInt([0, 1, 2, 3].reduce((x, k) => x | ((v >> k) & 1 ? 0xf << (4 * k) : 0), 0)))
    const hashes = Array.from({ length: 12_000 }, (_, i) => {
      const j = Math.imul(i, 40_503) & 0xffff
      return (nib[(j >> 12) & 15]! << 48n) | (nib[(j >> 8) & 15]! << 32n) | (nib[(j >> 4) & 15]! << 16n) | nib[j & 15]!
    })
    const texts: Fingerprint[] = hashes.map((hash, i) => ({ url: `https://evil.example/${i.toString().padStart(6, '0')}`, hash, words: 100 }))
    // The last page's four band values were each already held by more than GROUP_BUCKET_MAX earlier groups.
    const band = (h: bigint, b: number) => Number((h >> BigInt(16 * b)) & 0xffffn)
    for (let b = 0; b < 4; b++) expect(hashes.slice(0, -1).filter((h) => band(h, b) === band(hashes.at(-1)!, b)).length).toBeGreaterThan(GROUP_BUCKET_MAX)
    texts.push({ url: 'https://evil.example/~copy', hash: hashes.at(-1)!, words: 100 })
    const groups = await groupDuplicates(texts)
    expect(groups).toHaveLength(12_000)
    expect(groups.at(-1)!.map((p) => p.url)).toEqual(['https://evil.example/011999', 'https://evil.example/~copy'])
  }, 60_000)

  it('where a band is full, a page that shares only that band with its group may start its own (documented limit)', async () => {
    // GROUP_BUCKET_MAX + 1 groups all in band 0 = 0; the last of them is not added to that bucket.
    const r = rng(9)
    const heads: Fingerprint[] = []
    while (heads.length <= GROUP_BUCKET_MAX) heads.push({ url: `https://a.example/${heads.length.toString().padStart(5, '0')}`, hash: u64(r) & 0xffff_ffff_ffffn, words: 100 })
    const last = heads.at(-1)!
    // 3 bits from the last group's first page, one in each of bands 1 to 3, so band 0 is the only one they share.
    const near = { url: 'https://a.example/~near', hash: last.hash ^ (1n << 0n) ^ (1n << 16n) ^ (1n << 32n), words: 100 }
    const groups = await groupDuplicates([...heads, near])
    const naiveGroups = naive([...heads, near])
    // Comparing all puts it with the last group (unless an earlier random head is within 3 bits, which seed 9 avoids).
    expect(naiveGroups.at(-1)!.map((p) => p.url)).toEqual([last.url, near.url])
    expect(groups.at(-1)!.map((p) => p.url)).toEqual([near.url])
  }, 30_000)

  it('gives exactly the same groups when a band holds exactly GROUP_BUCKET_MAX groups', async () => {
    // The same heads as above but one fewer, so the bucket is full but nothing was left out of it.
    const r = rng(9)
    const heads: Fingerprint[] = []
    while (heads.length < GROUP_BUCKET_MAX) heads.push({ url: `https://a.example/${heads.length.toString().padStart(5, '0')}`, hash: u64(r) & 0xffff_ffff_ffffn, words: 100 })
    const last = heads.at(-1)!
    const near = { url: 'https://a.example/~near', hash: last.hash ^ (1n << 0n) ^ (1n << 16n) ^ (1n << 32n), words: 100 }
    const groups = await groupDuplicates([...heads, near])
    expect(urls(groups)).toEqual(urls(naive([...heads, near])))
    expect(groups.at(-1)!.map((p) => p.url)).toEqual([last.url, near.url])
  }, 30_000)

  it('yields to the event loop while grouping, so the worker keeps sending heartbeats', async () => {
    let beats = 0
    // The worker's lease heartbeat is a setInterval in the same process.
    const heartbeat = setInterval(() => { beats++ }, 1)
    try {
      await groupDuplicates(fixture(20_000, 7))
    } finally {
      clearInterval(heartbeat)
    }
    expect(beats).toBeGreaterThan(0)
  }, 30_000)
})

const para = (seed: string, n = 30) => Array.from({ length: n }, (_, i) => `${seed} sentence number ${i} talks about ${seed}${i * 3} and ${seed}${i * 7}.`).join(' ')
const html = (title: string, main: string, head = '', year = 2026) => `<!doctype html><html lang="en"><head><title>${title}</title>${head}</head><body><nav><a href="/">Home</a> <a href="/about">About</a> <a href="/copy">Copy</a> <a href="/copy2">Copy 2</a> <a href="/canon">Canon</a> <a href="/empty">Empty</a> <a href="/stub">Stub</a> <a href="/draft">Draft</a> <a href="/docs">Docs</a> <a href="/gallery">Gallery</a> <a href="/login">Sign in</a> <a href="/nan">NaN</a> <a href="/terms-old">Terms</a> <a href="/terms-new">New terms</a> <a href="/archive">Archive</a> <a href="/webforms">Hours</a></nav><main>${main}</main><footer><p>© 2019-${year} Shop Ltd</p></footer></body></html>`

let origin: string
let server: http.Server
let year = 2026
beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    const page = (title: string, main: string, head = '') => res.end(html(title, main, head, year))
    if (req.url === '/') return page('Home', `<h1>Shop</h1><p>${para('home')}</p><p>Hello {{ customer.name }}, your total is $NaN.</p>`)
    if (req.url === '/about') return page('About', `<h1>About</h1><p>${para('about')}</p>`)
    if (req.url === '/copy') return page('Copy', `<h1>About us</h1><p>${para('about')}</p>`)
    if (req.url === '/copy2') return page('Copy 2', `<h1>About</h1><p>${para('about')}</p><p>Last line differs.</p>`)
    // Says it is a copy of /about: not reported.
    if (req.url === '/canon') return page('Canon', `<h1>About</h1><p>${para('about')}</p>`, '<link rel="canonical" href="/about">')
    if (req.url === '/empty') return page('Empty', '<h1>Coming soon</h1>')
    if (req.url === '/stub') return page('Stub', '<p>Moved.</p>', '<meta http-equiv="refresh" content="0; url=/about">')
    if (req.url === '/draft') return page('Draft', '<p>Lorem ipsum.</p>', '<meta name="robots" content="noindex">')
    // Documentation that shows template tags and values as code is fine.
    if (req.url === '/docs') return page('Docs', `<h1>Templates</h1><p>${para('docs')}</p><p>Write <code>{{ name }}</code> to print a name; an unset one prints <code>undefined</code>.</p><pre>Lorem ipsum {{ x }}\nNaN</pre>`)
    // Few words, but its images say what it is.
    if (req.url === '/gallery') return page('Gallery', `<h1>Gallery</h1>${Array.from({ length: 12 }, (_, i) => `<img src="/i${i}.jpg" alt="Our shop front seen from the street, photo ${i}">`).join('')}`)
    if (req.url === '/terms-old') return page('Terms', `<h1>Terms</h1><p>Last updated: 4 January 2024</p><p>${para('terms')}</p><p>Buy Acme Classic today, or see <code>Acme Classic</code> in the API.</p>`)
    if (req.url === '/terms-new') return page('New terms', `<h1>New terms</h1><p>Last updated: 4 October 2026</p><p>${para('newterms')}</p>`)
    // Two clicks from the start page: an old post may be old.
    if (req.url === '/archive') return page('Archive', `<h1>Archive</h1><p>${para('archive')}</p><p><a href="/archive/post">An old post</a></p>`)
    if (req.url === '/archive/post') return page('Old post', `<h1>Old post</h1><p>Last updated: 1 May 2019</p><p>${para('oldpost')}</p>`)
    // ASP.NET WebForms: the whole page inside one form, with only hidden fields. Its text is its content (V2-COR-16).
    if (req.url === '/webforms') return res.end('<!doctype html><html lang="en"><head><title>Hours</title></head><body><form id="aspnetForm" method="post"><input type="hidden" name="__VIEWSTATE" value="x"><h1>Opening hours</h1><p>We are open from nine until five on weekdays and from ten until four on Saturdays, and closed on Sundays.</p></form></body></html>')
    // A sign-in page has a form, not prose.
    if (req.url === '/login') return page('Sign in', '<h1>Sign in</h1><form method="post"><label>Email <input type="email" name="e"></label><button>Continue</button></form>')
    // A reference page named after a value, with the value in a table and no code markup around it.
    if (req.url === '/nan') return page('NaN', `<h1>NaN</h1><p>${para('nan')}</p><table><tr><th>Value</th></tr><tr><td>NaN</td></tr><tr><td>undefined</td></tr></table>`)
    res.end('')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const run = (today: string) => crawl(
  { spec_version: 1, job_id: 'c', target: { start_url: `${origin}/` }, scope: { allow_private: true }, limits: { per_host_rps: 50 }, suites: { content: { enabled: true, config: { today, dictionary: [{ term: 'Acme Classic', use: 'Acme One' }] } } } },
  { sink: new MemorySink(), throttle: new HostThrottle(), suites: [contentSuite] },
)
const at = (r: Awaited<ReturnType<typeof run>>, id: string) => r.findings.filter((f) => f.rule_id === id).map((f) => [f.url?.replace(origin, '') ?? null, f.evidence] as const)

describe('content suite on a site', () => {
  it('declares its rules with docs pages', () => {
    expect(CONTENT_RULES.map((r) => [r.id, r.severity, r.docs_slug])).toEqual([
      ['content.placeholder', 'high', 'content-placeholder'], ['content.copyright_stale', 'low', 'content-copyright-stale'],
      ['content.empty_page', 'medium', 'content-empty-page'], ['content.dictionary', 'medium', 'content-dictionary'], ['content.date_stale', 'info', 'content-date-stale'],
      ['content.duplicate', 'low', 'content-duplicate'],
    ])
  })

  it('reports each seeded defect once, and none of the pages that only look like one', async () => {
    year = 2026
    const r = await run('2026-11-20')
    expect(r.suiteErrors).toEqual([])
    // The home page: an unrendered tag and a NaN price. The noindex draft's lorem ipsum too: a visitor can still read it. Not the docs page's code.
    expect(at(r, 'content.placeholder').map(([u, e]) => [u, (e as { kind: string }).kind]).sort()).toEqual([['/', 'empty_value'], ['/', 'template_tag'], ['/draft', 'lorem_ipsum']])
    expect(at(r, 'content.placeholder').find(([, e]) => (e as { kind: string }).kind === 'template_tag')![1]).toMatchObject({ quote: expect.stringContaining('{{ customer.name }}') })
    // Empty: only the page with a heading and nothing else. Not the redirect stub, the noindex draft, the gallery, the sign-in form or the WebForms page.
    expect(at(r, 'content.empty_page')).toEqual([['/empty', { words: 2, title: 'Empty' }]])
    // /about, /copy and /copy2 say the same thing; /canon has declared itself a copy.
    expect(at(r, 'content.duplicate')).toEqual([['/about', { pages: 3, same_as: [`${origin}/copy`, `${origin}/copy2`], words: expect.any(Number) }]])
    expect(r.findings.find((f) => f.rule_id === 'content.duplicate')!.title).toBe('3 pages with the same content')
    // The footer names this year.
    expect(at(r, 'content.copyright_stale')).toEqual([])
    // The listed term, once per page, in prose only (the code sample on the same page is not counted).
    expect(at(r, 'content.dictionary')).toEqual([['/terms-old', { term: 'Acme Classic', use: 'Acme One', quote: 'Buy Acme Classic today, or see in the API.', count: 1 }]])
    expect(r.findings.find((f) => f.rule_id === 'content.dictionary')).toMatchObject({ severity: 'medium', title: '"Acme Classic" is on your list of words not to use' })
    // January 2024 is 34 months before November 2026; October 2026 is recent; the old post is two clicks away.
    expect(at(r, 'content.date_stale')).toEqual([['/terms-old', { quote: 'Last updated: 4 January 2024', months_old: 34 }]])
  }, 60_000)

  it('reports a stale copyright year once for the site, with where it was seen', async () => {
    year = 2024
    const r = await run('2026-01-05')
    const found = at(r, 'content.copyright_stale')
    expect(found).toHaveLength(1)
    expect(found[0]).toEqual([null, { year: 2024, this_year: 2026, quote: '© 2019-2024', seen_on: expect.stringContaining(origin), pages: 16 }])
    expect(r.findings.find((f) => f.rule_id === 'content.copyright_stale')).toMatchObject({ severity: 'low', title: 'Copyright year is 2024' })
    year = 2026
  }, 60_000)
})

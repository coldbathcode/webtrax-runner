/**
 * The `compat` suite (C06.10 slice d; plan/06-check-suites/browsers-and-devices.md):
 * what differs between browser engines (Chromium, WebKit, Firefox) on the
 * same page.
 *
 * `compat.engine.error`: a page throws an uncaught error, crashes or does not
 * load in one engine while another engine loads it cleanly. A page that fails
 * everywhere is the site's own bug, not a compatibility one, and is left to
 * the other suites. One finding per page, whichever engines failed (the
 * profile and engine are never part of the fingerprint); `evidence.profiles`
 * lists where it failed.
 *
 * It reads what the engine records about each load (`BrowserPage.errors`).
 * It ships in this package, beside the other cross-engine rule
 * (`performance.engine.weight_differs`), so the CLI and the docs get it
 * without a new package; it is its own suite all the same.
 *
 * Information for now, like `performance.engine.weight_differs`: the spec
 * asks cross-engine findings to prove their precision before they count, and
 * the `compat` suite is never in the Health Score.
 */
import type { BrowserProfileId, RuleMeta } from '@webtrax/protocol'
import { PROFILES, type BrowserEngine, type CheckSuite } from '@webtrax/engine'

export const COMPAT_RULES: RuleMeta[] = [
  {
    id: 'compat.engine.error',
    suite: 'compat',
    title: 'The page breaks in one browser engine only',
    version: 1,
    severity: 'info',
    why: 'In one browser engine (WebKit, the engine behind Safari, Firefox or Chromium) the page threw an uncaught script error, crashed or did not load, while another engine loaded it cleanly. A script that stops early can leave menus, links and forms dead for everyone on that browser. Information while cross-engine checks prove themselves: not counted in the score. WebKit here is Playwright\'s build, not Safari itself.',
    fix: 'Open the page in the engines the finding lists and read its errors: usually a newer JavaScript or Web API feature one engine lacks, or code that sniffs the browser. Check support before using a feature, or add a fallback.',
    docs_slug: 'compat-engine-error',
    tags: [],
  },
]

/** Messages kept per profile in a finding. */
const ERRORS_SHOWN = 3

interface Load { errors: string[]; loaded: boolean }

/** Per crawl: each page's loads, by browser profile. */
const loadsSeen = new WeakMap<object, Map<string, Partial<Record<BrowserProfileId, Load>>>>()

/**
 * Whether engines disagree on whether a page works: some engine failed on
 * every profile it loaded the page as, and another engine never failed. Null
 * when fewer than two engines loaded it, or they agree.
 */
export function engineErrorDiffers(byProfile: Partial<Record<BrowserProfileId, Load>>): { engines: BrowserEngine[]; profiles: BrowserProfileId[]; clean_profiles: BrowserProfileId[]; errors: Partial<Record<BrowserProfileId, string[]>> } | null {
  const failed = (l: Load) => !l.loaded || l.errors.length > 0
  const byEngine = new Map<BrowserEngine, Load[]>()
  for (const [p, l] of Object.entries(byProfile) as [BrowserProfileId, Load][]) byEngine.set(PROFILES[p].engine, [...(byEngine.get(PROFILES[p].engine) ?? []), l])
  if (byEngine.size < 2) return null
  // An engine that failed on only some of its sizes is unsure: left out on both sides.
  const broken = [...byEngine].filter(([, ls]) => ls.every(failed)).map(([e]) => e)
  const clean = [...byEngine].filter(([, ls]) => !ls.some(failed)).map(([e]) => e)
  if (!broken.length || !clean.length) return null
  const profiles = (Object.keys(byProfile) as BrowserProfileId[]).filter((p) => broken.includes(PROFILES[p].engine)).sort()
  const cleanProfiles = (Object.keys(byProfile) as BrowserProfileId[]).filter((p) => clean.includes(PROFILES[p].engine)).sort()
  const errors: Partial<Record<BrowserProfileId, string[]>> = {}
  for (const p of profiles) {
    const l = byProfile[p]!
    errors[p] = l.loaded ? l.errors.slice(0, ERRORS_SHOWN) : ['the page did not load', ...l.errors].slice(0, ERRORS_SHOWN)
  }
  return { engines: broken.sort(), profiles, clean_profiles: cleanProfiles, errors }
}

export const compatSuite: CheckSuite = {
  id: 'compat',
  version: '1.0.0',
  requires: ['browser'],
  rules: COMPAT_RULES,
  // The same shallowest pages the performance suite measures, so a run with both loads nothing extra.
  defaultSample: 10,
  // Engines are compared on the same page: every profile loads it.
  everyProfile: true,

  onBrowserPage(ctx, bp) {
    // An error page is the server's answer, the same in every engine: not a script problem.
    if (bp.status !== null && bp.status >= 400) return
    const pages = loadsSeen.get(ctx) ?? loadsSeen.set(ctx, new Map()).get(ctx)!
    const page = pages.get(bp.url) ?? pages.set(bp.url, {}).get(bp.url)!
    page[bp.profile] = { errors: [...bp.errors], loaded: bp.status !== null }
  },

  async onSite(ctx) {
    for (const [url, byProfile] of [...(loadsSeen.get(ctx) ?? [])].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const d = engineErrorDiffers(byProfile)
      if (d) await ctx.emit({ rule_id: 'compat.engine.error', url, evidence: d })
    }
  },
}

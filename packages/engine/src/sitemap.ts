/** Sitemaps and sitemap indexes (sitemaps.org). Index recursion is new in v2. */

export interface ParsedSitemap {
  isIndex: boolean
  locs: string[]
  /** Parsing stopped at `max`: the sitemap lists more (kept) locations than were returned. */
  more: boolean
}

export interface ParseSitemapOptions {
  /** Stop after this many locations (V2-COR-14: a 10 MB sitemap is not parsed whole when the run keeps only a few). */
  max?: number
  /** Only locations this accepts are returned and counted towards `max`. */
  keep?: (loc: string) => boolean
}

const decodeXmlEntities = (value: string) =>
  value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')

/** Whether the document is a sitemap index (its `<loc>`s are other sitemaps). */
export const isSitemapIndex = (xml: string) => /<sitemapindex[\s>]/i.test(xml)

/**
 * Same extraction as v1 (`<loc>` values, entity-decoded, de-duplicated), plus index detection.
 * Reads one `<loc>` at a time and stops at `max`, so only what is kept is ever materialised.
 */
export function parseSitemap(xml: string, o: ParseSitemapOptions = {}): ParsedSitemap {
  const max = o.max ?? Infinity
  const locs = new Set<string>()
  const re = /<loc>([^<]+)<\/loc>/gi
  let more = false
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const loc = decodeXmlEntities(m[1]!.trim())
    if (!loc || locs.has(loc) || (o.keep && !o.keep(loc))) continue
    if (locs.size >= max) { more = true; break }
    locs.add(loc)
  }
  return { isIndex: isSitemapIndex(xml), locs: [...locs], more }
}

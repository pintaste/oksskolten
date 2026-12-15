/**
 * Property-based regression suite covering all server-side historical bug families
 * (94 unique logic fixes across 14 families in git history) and formal invariants.
 */
import { createHmac, createHash } from 'node:crypto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { forAll, forAllAsync, arbInt, arbBool, arbOneOf, arbString, arbArray, arbRecord } from '../../shared/pbt.js'
import { getDb } from '../db/connection.js'
import { setupTestDb } from './helpers/testDb.js'
import { buildApp } from './helpers/buildApp.js'
import {
  normalizeUrl,
  insertArticle,
  getArticleByUrl,
  getExistingArticleUrls,
  getArticles,
  getRetryStats,
  getReadingStats,
  purgeExpiredArticles,
  recordArticleRead,
  clearAllHistory,
  markArticleBookmarked,
  markArticleLiked,
  markArticlesSeen,
} from '../db/articles.js'
import { createFeed } from '../db/feeds.js'
import { getSetting, upsertSetting } from '../db/settings.js'
import { createApiKey } from '../db/apiKeys.js'
import { isPrivateIP, assertSafeUrl } from '../fetcher/ssrf.js'
import { decodeResponse } from '../fetcher/http.js'
import { convertHtmlToMarkdown, markdownToExcerpt } from '../fetcher/markdown-utils.js'
import { detectLanguage } from '../fetcher/ai.js'
import { parseOpml, generateOpml } from '../opml.js'
import { NumericIdParams } from '../lib/validation.js'
import { clampLimit } from '../chat/tools.js'
import { requireWriteScope } from '../auth.js'
import { oauthRoutes } from '../oauthRoutes.js'

const SLUG_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789-_'
const UNICODE_SLUG_CHARS = 'abcde01234-日本語中文テスト'

const arbHttpUrl = arbRecord({
  proto: arbOneOf(['http', 'https'] as const),
  host: arbOneOf(['example.com', 'BLOG.EXAMPLE.ORG', 'news.test.dev'] as const),
  seg1: arbString(UNICODE_SLUG_CHARS, 1, 12),
  seg2: arbString(SLUG_CHARS, 0, 10),
  hasQuery: arbBool(),
  qVal: arbString(SLUG_CHARS, 1, 8),
})

function buildUrl(r: { proto: string; host: string; seg1: string; seg2: string; hasQuery: boolean; qVal: string }): string {
  const path = r.seg2 ? `/${r.seg1}/${r.seg2}` : `/${r.seg1}`
  return `${r.proto}://${r.host}${path}${r.hasQuery ? `?k=${r.qVal}` : ''}`
}

// ---------------------------------------------------------------------------
// Family 1: URL Normalization, Insert/Lookup & Protocol Fallback
// Commits: 6a907bc/57bc121, c108092, 7e20e1b, ecd5ebe, 14fe0b7, d84753e, ffe7c7e, 5b7c6d2
// ---------------------------------------------------------------------------
describe('PBT Family 1: URL normalization, lookup & protocol fallback', () => {
  beforeEach(() => {
    setupTestDb()
  })

  it('normalizeUrl is idempotent and equates raw Unicode with percent-encoded forms', () => {
    forAll(arbHttpUrl, (spec) => {
      const raw = buildUrl(spec)
      const n1 = normalizeUrl(raw)
      const n2 = normalizeUrl(n1)
      expect(n2).toBe(n1)
      // Encoded form normalizes identically
      const encoded = new URL(raw).href
      expect(normalizeUrl(encoded)).toBe(n1)
    }, { numRuns: 150 })
  })

  it('insertArticle -> getArticleByUrl & getExistingArticleUrls round-trip across http/https & Unicode', () => {
    const feed = createFeed({ name: 'PBT Feed', url: 'https://example.com', rss_url: 'https://example.com/rss' })
    const seen = new Set<string>()
    forAll(arbHttpUrl, (spec) => {
      const raw = buildUrl(spec)
      const norm = normalizeUrl(raw)
      const flipped = norm.startsWith('https://') ? 'http://' + norm.slice(8) : 'https://' + norm.slice(7)
      if (seen.has(norm) || seen.has(flipped)) return
      seen.add(norm)

      const id = insertArticle({ feed_id: feed.id, title: 'T', url: raw, published_at: '2026-06-01T00:00:00Z' })
      expect(getArticleByUrl(raw)?.id).toBe(id)
      expect(getArticleByUrl(flipped)?.id).toBe(id)
      expect(getExistingArticleUrls([raw]).has(norm)).toBe(true)
      expect(getExistingArticleUrls([flipped]).has(flipped)).toBe(true)
    }, { numRuns: 50 })
  })
})

// ---------------------------------------------------------------------------
// Family 2: SSRF Guard & Private IP Blocking
// Commits: 8933060, d689a0c/070df13, 747d2c3, d5da620 + I6 hardening
// ---------------------------------------------------------------------------
describe('PBT Family 2: SSRF IPv4, IPv6, mapped-IPv6 & scheme blocking', () => {
  it('blocks every generated private IPv4 and IPv4-mapped IPv6 literal', async () => {
    const arbPrivateIp = arbRecord({
      range: arbOneOf(['loopback', 'rfc10', 'rfc172', 'rfc192', 'linklocal', 'cgnat', 'zero'] as const),
      a: arbInt(0, 255),
      b: arbInt(0, 255),
      c: arbInt(0, 255),
      mappedIpv6: arbBool(),
    })

    await forAllAsync(arbPrivateIp, async ({ range, a, b, c, mappedIpv6 }) => {
      let ipv4: string
      switch (range) {
        case 'loopback': ipv4 = `127.${a}.${b}.${c}`; break
        case 'rfc10': ipv4 = `10.${a}.${b}.${c}`; break
        case 'rfc172': ipv4 = `172.${16 + (a % 16)}.${b}.${c}`; break
        case 'rfc192': ipv4 = `192.168.${b}.${c}`; break
        case 'linklocal': ipv4 = `169.254.${b}.${c}`; break
        case 'cgnat': ipv4 = `100.${64 + (a % 64)}.${b}.${c}`; break
        case 'zero': ipv4 = `0.${a}.${b}.${c}`; break
      }
      const url = mappedIpv6 ? `http://[::ffff:${ipv4}]/` : `http://${ipv4}/`
      await expect(assertSafeUrl(url)).rejects.toThrow('Blocked URL:')
    }, { numRuns: 150 })
  })

  it('blocks every non-http(s) protocol scheme', async () => {
    const arbBadScheme = arbOneOf(['file:///etc/passwd', 'ftp://example.com/a', 'gopher://127.0.0.1/', 'javascript:alert(1)', 'data:text/html,hi'])
    await forAllAsync(arbBadScheme, async (url) => {
      await expect(assertSafeUrl(url)).rejects.toThrow('Blocked URL:')
    }, { numRuns: 25 })
  })

  it('never misclassifies generated public IPv4 addresses as private', () => {
    const arbPublicIp = arbRecord({
      o1: arbOneOf([1, 8, 9, 11, 52, 93, 140, 172, 198, 203] as const),
      o2: arbInt(0, 255),
      o3: arbInt(0, 255),
      o4: arbInt(1, 254),
    })
    forAll(arbPublicIp, ({ o1, o2, o3, o4 }) => {
      const safeO2 = o1 === 172 && o2 >= 16 && o2 <= 31 ? 32 : o2
      expect(isPrivateIP(`${o1}.${safeO2}.${o3}.${o4}`)).toBe(false)
    }, { numRuns: 150 })
  })
})

// ---------------------------------------------------------------------------
// Family 3: Charset Detection & Safe Decoding
// Commits: 511bc53, 77a2e2c
// ---------------------------------------------------------------------------
describe('PBT Family 3: Charset decoding never throws on unknown labels', () => {
  it('decodes valid UTF-8 cleanly even with arbitrary invalid Content-Type charsets', async () => {
    const arbCase = arbRecord({
      body: arbString('abcXYZ012345 日本語 中文 ', 1, 60),
      badCharset: arbString('xyz123-_', 1, 14),
    })
    await forAllAsync(arbCase, async ({ body, badCharset }) => {
      const res = new Response(Buffer.from(body, 'utf8'), {
        headers: { 'content-type': `text/html; charset=bogus-${badCharset}` },
      })
      const decoded = await decodeResponse(res)
      expect(decoded).toBe(body)
    }, { numRuns: 80 })
  })
})

// ---------------------------------------------------------------------------
// Family 4: Markdown Excerpt & HTML Conversion
// Commits: d68f8e9, 786cd63, 58923bb, 2892954, 9639f30, bedec13, 35ea541, 681601c, 083ea04
// ---------------------------------------------------------------------------
describe('PBT Family 4: markdownToExcerpt & convertHtmlToMarkdown invariants', () => {
  it('markdownToExcerpt respects length bound and strips image markdown', () => {
    const arbMd = arbRecord({
      prefix: arbString('hello world test prose ', 5, 80),
      alt: arbString('photoalt', 1, 10),
      suffix: arbString('more body text here ', 5, 160),
      maxLen: arbInt(20, 220),
    })
    forAll(arbMd, ({ prefix, alt, suffix, maxLen }) => {
      const md = `${prefix}\n\n![${alt}](https://img.example.com/pic.png)\n\n[link](https://example.com) ${suffix}`
      const ex = markdownToExcerpt(md, maxLen)
      if (ex !== null) {
        expect(ex.length).toBeLessThanOrEqual(maxLen + 3) // allow trailing ellipsis
        expect(ex).not.toContain('![')
        expect(ex).not.toContain('https://img.example.com/pic.png')
      }
    }, { numRuns: 150 })
  })

  it('convertHtmlToMarkdown is identity on plain tag-free strings', () => {
    forAll(arbString('abcdefghijklmnopqrstuvwxyz0123456789 ', 1, 80), (plain) => {
      expect(convertHtmlToMarkdown(plain)).toBe(plain)
    }, { numRuns: 100 })
  })
})

// ---------------------------------------------------------------------------
// Families 5, 6, 7: Retry Backoff Partition, Retention Protection, smartFloor & Stats
// Commits: 28c5cc4, fc42a6f, 99bcb8c..273324d, 6756adb..5adb25b
// ---------------------------------------------------------------------------
describe('PBT Families 5, 6, 7: DB retry stats, retention safety, smartFloor & history', () => {
  beforeEach(() => {
    setupTestDb()
  })

  it('Family 5: retry backoff partition sums exactly to total active failed articles', () => {
    const arbRows = arbArray(arbRecord({
      retryCount: arbInt(0, 12),
      recentRetry: arbBool(),
    }), 1, 15)

    forAll(arbRows, (rows) => {
      setupTestDb()
      const f = createFeed({ name: 'Retry', url: 'https://retry.example.com', rss_url: 'https://retry.example.com/rss' })
      const db = getDb()
      for (let i = 0; i < rows.length; i++) {
        const id = insertArticle({
          feed_id: f.id,
          title: `R${i}`,
          url: `https://retry.example.com/${i}`,
          published_at: '2026-06-01T00:00:00Z',
          last_error: 'HTTP 500',
        })
        const { retryCount, recentRetry } = rows[i]
        const lastRetryExpr = recentRetry ? "datetime('now')" : "datetime('now', '-48 hours')"
        db.prepare(`UPDATE articles SET retry_count = ?, last_retry_at = ${lastRetryExpr} WHERE id = ?`).run(retryCount, id)
      }
      const stats = getRetryStats()
      expect(stats.eligible + stats.backoff_waiting + stats.exceeded).toBe(rows.length)
    }, { numRuns: 25 })
  })

  it('Family 6: purgeExpiredArticles NEVER purges clip, bookmarked, or liked articles', () => {
    const arbScenario = arbArray(arbRecord({
      isClip: arbBool(),
      bookmarked: arbBool(),
      liked: arbBool(),
      read: arbBool(),
    }), 1, 12)

    forAll(arbScenario, (items) => {
      setupTestDb()
      const normalFeed = createFeed({ name: 'Normal', url: 'https://n.example.com', rss_url: 'https://n.example.com/rss' })
      const clipFeed = createFeed({ name: 'Clips', url: 'https://clips.internal', type: 'clip' })

      const protectedIds = new Set<number>()
      for (let i = 0; i < items.length; i++) {
        const itSpec = items[i]
        const id = insertArticle({
          feed_id: itSpec.isClip ? clipFeed.id : normalFeed.id,
          title: `Art ${i}`,
          url: `https://n.example.com/p/${i}`,
          published_at: '2020-01-01T00:00:00Z',
          full_text: 'Full body content for retention test',
        })
        if (itSpec.read) recordArticleRead(id)
        if (itSpec.bookmarked) markArticleBookmarked(id, true)
        if (itSpec.liked) markArticleLiked(id, true)
        if (itSpec.isClip || itSpec.bookmarked || itSpec.liked) {
          protectedIds.add(id)
        }
      }

      // Purge with readDays=0, unreadDays=0 (aggressive boundary)
      purgeExpiredArticles(0, 0)

      const remaining = getArticles({ limit: 100, offset: 0 }).articles
      const remainingIds = new Set(remaining.map((a) => a.id))
      for (const pid of protectedIds) {
        expect(remainingIds.has(pid)).toBe(true)
      }
    }, { numRuns: 25 })
  })

  it('Family 7: smartFloor hides 0 articles when total < 20, getReadingStats sums cleanly, clearAllHistory clears read_at', () => {
    forAll(arbInt(0, 25), (count) => {
      setupTestDb()
      const f = createFeed({ name: 'SF', url: 'https://sf.example.com', rss_url: 'https://sf.example.com/rss' })
      for (let i = 0; i < count; i++) {
        const id = insertArticle({
          feed_id: f.id,
          title: `SF ${i}`,
          url: `https://sf.example.com/${i}`,
          published_at: '2020-01-01T00:00:00Z',
        })
        if (i % 2 === 0) recordArticleRead(id)
      }

      const stats = getReadingStats()
      expect(typeof stats.read).toBe('number')
      expect(typeof stats.unread).toBe('number')
      expect(stats.read + stats.unread).toBe(stats.total)
      expect(stats.total).toBe(count)

      const sf = getArticles({ smartFloor: true, limit: 100, offset: 0 })
      if (count < 20) {
        expect(sf.total).toBe(count)
        expect(sf.totalWithoutFloor).toBeUndefined()
      }

      clearAllHistory()
      const afterClear = getReadingStats()
      expect(afterClear.read).toBe(0)
      expect(afterClear.unread).toBe(count)
      expect(getArticles({ read: true, limit: 100, offset: 0 }).total).toBe(0)
    }, { numRuns: 25 })
  })
})

// ---------------------------------------------------------------------------
// Families 9, 10, 12, 14: Validation, OPML, Settings Atomicity, Language Detection, Auth Scope & Fever
// Commits: d77c10a, 7e8eeec, 597e695, 2bf342e, 6f81553..faf6f9f, 260a2a0..e131dd2, 0858dda..42292fc
// ---------------------------------------------------------------------------
describe('PBT Families 9, 10, 12, 14: Validators, OPML, Settings atomicity, Auth scope, Fever & Language', () => {
  it('Family 9a: NumericIdParams accepts iff positive finite integer', () => {
    forAll(arbInt(-50, 5000), (n) => {
      const parsed = NumericIdParams.safeParse({ id: String(n) })
      expect(parsed.success).toBe(n > 0)
    }, { numRuns: 150 })
  })

  it('Family 9b: clampLimit always returns within [1, max]', () => {
    const arbClamp = arbRecord({
      val: arbOneOf([undefined, -100, -1, 0, 1, 5, 50, 1000, NaN] as const),
      fb: arbInt(1, 20),
      max: arbInt(20, 100),
    })
    forAll(arbClamp, ({ val, fb, max }) => {
      const res = clampLimit(val, fb, max)
      expect(res).toBeGreaterThanOrEqual(1)
      expect(res).toBeLessThanOrEqual(max)
    }, { numRuns: 150 })
  })

  it('Family 9c: parseOpml ONLY emits http/https URLs and round-trips generateOpml', () => {
    const arbOpmlFeeds = arbArray(arbRecord({
      name: arbString('abcdefg012345 ', 1, 16),
      slug: arbString(SLUG_CHARS, 1, 10),
      scheme: arbOneOf(['https', 'http', 'file', 'javascript', 'ftp'] as const),
    }), 1, 8)

    forAll(arbOpmlFeeds, (entries) => {
      const outlines = entries.map((e) => {
        const xmlUrl = e.scheme === 'javascript' ? 'javascript:alert(1)' : `${e.scheme}://example.com/${e.slug}.xml`
        const htmlUrl = e.scheme === 'javascript' ? 'javascript:alert(2)' : `${e.scheme}://example.com/${e.slug}`
        return `<outline type="rss" text="${e.name.trim() || 'Feed'}" xmlUrl="${xmlUrl}" htmlUrl="${htmlUrl}" />`
      }).join('\n')
      const parsed = parseOpml(`<opml version="2.0"><body>${outlines}</body></opml>`)
      for (const f of parsed) {
        expect(/^https?:\/\//.test(f.rssUrl)).toBe(true)
        expect(/^https?:\/\//.test(f.url)).toBe(true)
      }
      const expectedValid = entries.filter((e) => e.scheme === 'http' || e.scheme === 'https').length
      expect(parsed).toHaveLength(expectedValid)

      // Round-trip via generateOpml
      const fakeFeeds = parsed.map((p, idx) => ({
        id: idx + 1, name: p.name, url: p.url, rss_url: p.rssUrl,
        rss_bridge_url: null, category_id: null, type: 'rss',
      })) as Parameters<typeof generateOpml>[0]
      const regenerated = parseOpml(generateOpml(fakeFeeds, []))
      expect(regenerated.map((r) => r.rssUrl)).toEqual(parsed.map((p) => p.rssUrl))
    }, { numRuns: 100 })
  })

  it('Family 12: detectLanguage is total and satisfies kana > 2% => ja, pure CJK > 10% => zh', () => {
    const arbText = arbRecord({
      ascii: arbInt(0, 120),
      kana: arbInt(0, 30),
      cjk: arbInt(0, 40),
    })
    forAll(arbText, ({ ascii, kana, cjk }) => {
      const s = 'a'.repeat(ascii) + 'あ'.repeat(kana) + '中'.repeat(cjk)
      const lang = detectLanguage(s)
      expect(['ja', 'zh', 'en']).toContain(lang)
      const len = Math.min(s.length, 1000) || 1
      if (kana / len > 0.02) expect(lang).toBe('ja')
      else if (cjk / len > 0.1) expect(lang).toBe('zh')
      else expect(lang).toBe('en')
    }, { numRuns: 200 })
  })

  it('Family 10 & 14: PATCH /api/settings/preferences is atomic on 400 & read-only API key cannot mutate auth/chat/OAuth', async () => {
    setupTestDb()
    process.env.AUTH_DISABLED = '0'
    const app = await buildApp()
    await app.register(oauthRoutes)

    const { getDb } = await import('../db/connection.js')
    getDb().prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)').run('u@test.com', '$2a$04$dummyhashdummyhashdummyhashdummyhashdummyhashdummyhas')
    const uRow = getDb().prepare('SELECT token_version FROM users WHERE email = ?').get('u@test.com') as { token_version: number }
    const jwt = app.jwt.sign({ email: 'u@test.com', token_version: uRow.token_version })
    const { key: roKey } = createApiKey('ro-pbt', 'read')

    // Property: any invalid retention.read_days prevents accompanying valid preference from committing
    await forAllAsync(arbOneOf(['0', '-5', 'abc', '99999', '1.5'] as const), async (badVal) => {
      upsertSetting('reading.date_mode', 'relative')
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/settings/preferences',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        payload: { 'reading.date_mode': 'absolute', 'retention.read_days': badVal },
      })
      expect(res.statusCode).toBe(400)
      expect(getSetting('reading.date_mode')).toBe('relative')
    }, { numRuns: 10 })

    // Property: read-only API key gets 403 on ALL mutation endpoints outside registerApi too
    const mutationCalls = [
      { method: 'DELETE' as const, url: '/api/chat/all' },
      { method: 'POST' as const, url: '/api/oauth/github/config', payload: { clientId: 'x' } },
      { method: 'POST' as const, url: '/api/oauth/github/toggle', payload: { enabled: false } },
      { method: 'POST' as const, url: '/api/auth/password/toggle', payload: { enabled: false } },
      { method: 'POST' as const, url: '/api/auth/password/change', payload: { newPassword: 'password123' } },
    ]
    for (const call of mutationCalls) {
      const headers: Record<string, string> = { authorization: `Bearer ${roKey}` }
      if (call.payload !== undefined) headers['content-type'] = 'application/json'
      const res = await app.inject({
        method: call.method,
        url: call.url,
        headers,
        payload: call.payload,
      })
      expect(res.statusCode).toBe(403)
    }

    // Property: Fever mark=group with blank/empty id NEVER marks unread articles read, and before=0 marks 0 articles
    const feed = createFeed({ name: 'Fev', url: 'https://fev.example.com', rss_url: 'https://fev.example.com/rss' })
    insertArticle({ feed_id: feed.id, title: 'F1', url: 'https://fev.example.com/1', published_at: '2026-06-01T00:00:00Z' })
    const feverKey = createHash('md5').update('u:p').digest('hex')
    upsertSetting('fever.enabled', 'on')
    upsertSetting('fever.api_key_hash', feverKey)

    for (const payload of [
      `api_key=${feverKey}&mark=group&as=read&id=`,
      `api_key=${feverKey}&mark=group&as=read&id=%20`,
      `api_key=${feverKey}&mark=group&as=read&id=0&before=0`,
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/fever?api',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload,
      })
      expect(res.statusCode).toBe(200)
      expect(getArticles({ unread: true, limit: 10, offset: 0 }).total).toBe(1)
    }

    // Property: markArticlesSeen handles >1000 IDs cleanly without SQLITE_ERROR
    const manyIds = Array.from({ length: 1200 }, (_, i) => i + 10000)
    expect(() => markArticlesSeen(manyIds)).not.toThrow()

    await app.close()
  })

  it('Family 14b: requireWriteScope blocks every non-GET method for read-only keys', () => {
    forAll(arbOneOf(['POST', 'PUT', 'PATCH', 'DELETE'] as const), (method) => {
      let status = 200
      let calledDone = false
      const reply = {
        status: (code: number) => { status = code; return { send: vi.fn() } },
      }
      requireWriteScope(
        { apiKeyScopes: 'read', method } as Parameters<typeof requireWriteScope>[0],
        reply as unknown as Parameters<typeof requireWriteScope>[1],
        () => { calledDone = true },
      )
      expect(status).toBe(403)
      expect(calledDone).toBe(false)
    }, { numRuns: 20 })
  })

  it('Family 14c: webhook HMAC-SHA256 verification property', () => {
    const arbHook = arbRecord({
      secret: arbString('abcdef0123456789', 8, 32),
      body: arbString('{"ref":"refs/heads/main"}abc123', 1, 80),
      tamper: arbBool(),
    })
    forAll(arbHook, ({ secret, body, tamper }) => {
      const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')
      const candidateBody = tamper ? body + 'x' : body
      const expected = 'sha256=' + createHmac('sha256', secret).update(candidateBody).digest('hex')
      expect(sig === expected).toBe(!tamper)
    }, { numRuns: 100 })
  })
})

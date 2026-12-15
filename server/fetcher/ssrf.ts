import { lookup } from 'node:dns/promises'

function extractMappedIpv4(ip: string): string | null {
  const lower = ip.toLowerCase()
  // Dotted form: ::ffff:127.0.0.1 or ::127.0.0.1
  const dotted = lower.match(/^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
  if (dotted) return dotted[1]
  // Hex form produced by Node URL parser: ::ffff:7f00:1 or ::ffff:a9fe:a9fe
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (hex) {
    const hi = parseInt(hex[1], 16)
    const lo = parseInt(hex[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return null
}

function isPrivateIpv4(ip: string): boolean {
  if (/^127\./.test(ip)) return true
  if (/^10\./.test(ip)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true
  if (/^192\.168\./.test(ip)) return true
  if (/^169\.254\./.test(ip)) return true
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true // CGNAT 100.64.0.0/10
  if (/^0\./.test(ip)) return true // 0.0.0.0/8
  return false
}

export function isPrivateIP(ip: string): boolean {
  const normalized = ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  if (isPrivateIpv4(normalized)) return true
  const mapped = extractMappedIpv4(normalized)
  if (mapped && isPrivateIpv4(mapped)) return true
  // IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10)
  if (normalized === '::1' || normalized === '::' || /^f[cd]/.test(normalized) || /^fe[89ab]/.test(normalized)) {
    return true
  }
  return false
}

export function isSsrfError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('Blocked URL:')
}

export async function assertSafeUrl(url: string): Promise<void> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL: disallowed protocol ${parsed.protocol}`)
  }
  const hostname = parsed.hostname
  if (hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error(`Blocked URL: private hostname ${hostname}`)
  }
  // If hostname is already an IP literal, check directly
  if (/^[\d.]+$/.test(hostname) || hostname.startsWith('[')) {
    const ip = hostname.replace(/^\[|\]$/g, '')
    if (isPrivateIP(ip)) throw new Error(`Blocked URL: private IP ${ip}`)
    return
  }
  // Resolve all DNS records and check every resulting IP
  try {
    const resolved = await lookup(hostname, { all: true }) as
      | { address: string }[]
      | { address: string }
    const records = Array.isArray(resolved) ? resolved : [resolved]
    for (const rec of records) {
      if (isPrivateIP(rec.address)) {
        throw new Error(`Blocked URL: ${hostname} resolves to private IP ${rec.address}`)
      }
    }
  } catch (err) {
    if (isSsrfError(err)) throw err
    // DNS resolution failed — let the subsequent fetch handle it
  }
}

const MAX_REDIRECTS = 5
// Only actual redirect statuses per RFC 7231/7538.
// Excludes 300 (Multiple Choices) and 304 (Not Modified).
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export async function safeFetch(url: string, init?: RequestInit): Promise<Response> {
  await assertSafeUrl(url)
  let currentUrl = url
  for (let i = 0; i < MAX_REDIRECTS; i++) {
    const res = await fetch(currentUrl, { ...init, redirect: 'manual' })
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location')
      if (!location) throw new Error(`Redirect without Location header from ${currentUrl}`)
      currentUrl = new URL(location, currentUrl).href
      await assertSafeUrl(currentUrl)
      continue
    }
    return res
  }
  throw new Error(`Too many redirects (max ${MAX_REDIRECTS})`)
}

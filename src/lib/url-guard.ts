/**
 * SSRF guard for user-configurable outbound endpoints (AI base URLs, media URLs).
 * Blocks non-http(s) schemes, credentials-in-URL, and private/loopback/link-local
 * targets unless the target host[:port] is listed in SSRF_ALLOWED_HOSTS
 * (operator opt-in so self-hosted services like a local RAGFlow keep working).
 *
 * Note: hostname-based blocking is resolved at fetch time by the HTTP client;
 * DNS rebinding is out of scope for this single-operator deployment.
 */

export function isSafePublicUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }

  if (u.protocol !== "http:" && u.protocol !== "https:") return false
  if (u.username || u.password) return false

  const hostname = u.hostname.toLowerCase()

  if (
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".local")
  ) {
    return false
  }

  if (isPrivateIP(hostname) && !isAllowedHost(u)) return false

  return true
}

function isPrivateIP(hostname: string): boolean {
  const low = hostname.replace(/^\[|\]$/g, "")

  // IPv6 literals
  if (low === "::1" || low === "::") return true
  if (low.startsWith("fe80")) return true // link-local fe80::/10
  if (low.startsWith("::ffff:")) return true // IPv4-mapped
  if (/^f[cd][0-9a-f]{2}:/.test(low)) return true // fc00::/7 unique-local

  // IPv4 dotted-quad
  const m = low.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const octets = m.slice(1).map(Number)
  if (octets.some((n) => n < 0 || n > 255)) return true
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true // link-local incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 79) return true // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true // multicast/reserved
  return false
}

function isAllowedHost(u: URL): boolean {
  const allowed = (process.env.SSRF_ALLOWED_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  for (const entry of allowed) {
    if (entry.includes(":")) {
      if (u.host === entry) return true // host:port exact match
    } else if (u.hostname.toLowerCase() === entry) {
      return true // hostname matches on any port
    }
  }
  return false
}

/**
 * Throws when the URL targets a non-public host. Call before every server-side
 * fetch whose target derives from user configuration.
 */
export function assertSafePublicUrl(raw: string, label = "URL"): void {
  if (!isSafePublicUrl(raw)) {
    throw new Error(
      `${label} is blocked: only public http(s) targets are allowed unless allowlisted via SSRF_ALLOWED_HOSTS`
    )
  }
}

/**
 * Media URLs submitted with message/comment bodies must be either relative
 * /api/media/... paths (produced by our own uploader) or public absolute URLs.
 */
export function assertSafeMediaUrl(url: unknown): void {
  if (typeof url !== "string" || url.length > 2048) {
    throw new Error("Invalid media URL")
  }
  if (url.startsWith("/")) {
    if (!/^\/api\/media\/[A-Za-z0-9._-]{1,200}$/.test(url)) {
      throw new Error("Invalid media URL")
    }
    return
  }
  assertSafePublicUrl(url, "media URL")
}

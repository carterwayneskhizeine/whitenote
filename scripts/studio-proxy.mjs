#!/usr/bin/env node
/**
 * Prisma Studio 反向代理（供 Cloudflare 隧道访问）
 *
 * SECURITY: 只转发携带有效 Cloudflare Access JWT 的请求。cloudflared 会为通过
 * Access 验证的请求注入 cf-access-jwt-assertion 头；本代理用 CF 账号公钥（JWKS）
 * 验证 ES256 签名与有效期。绕过 Cloudflare 的直连（同机 Docker 容器）没有该头，
 * 一律 403。调试可用 STUDIO_PROXY_INSECURE=1 关闭校验（仅限本机排障）。
 */

import http from 'node:http'
import { createPublicKey, verify as cryptoVerify } from 'node:crypto'

const argv = process.argv.slice(2)
function arg(name, fallback) {
  const i = argv.indexOf('--' + name)
  const v = i >= 0 && argv[i + 1] ? argv[i + 1] : null
  return v === null ? fallback : v
}

const LISTEN_HOST = arg('listen', '172.17.0.1')
const LISTEN_PORT = Number(arg('port', '51212'))
const TARGET = arg('target', '127.0.0.1:51212')

const targetHost = TARGET.replace(/^https?:\/\//, '').split(':')[0]
const targetPort = Number(TARGET.replace(/^https?:\/\//, '').split(':')[1] || 51212)

// 与 Studio 的同源校验保持一致：必须是这两个 origin 之一
const ALLOWED_ORIGINS = new Set([
  'http://localhost:' + targetPort,
  'http://127.0.0.1:' + targetPort,
])

function rewriteOrigin(headers) {
  const origin = headers.origin
  if (!origin) return
  if (!ALLOWED_ORIGINS.has(origin)) {
    headers.origin = 'http://localhost:' + targetPort
  }
}

// ── Cloudflare Access JWT 验证 ──
const jwksCache = new Map()
const JWKS_TTL_MS = 3600000

function b64urlJson(part) {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

async function getJwks(iss) {
  const cached = jwksCache.get(iss)
  if (cached && Date.now() - cached.at < JWKS_TTL_MS) return cached.keys
  const res = await fetch(iss + '/cdn-cgi/access/certs')
  if (!res.ok) throw new Error('JWKS fetch failed: ' + res.status)
  const data = await res.json()
  const keys = Array.isArray(data.keys) ? data.keys : []
  jwksCache.set(iss, { keys, at: Date.now() })
  return keys
}

function rawSigToDer(raw) {
  if (raw.length !== 64 || raw[0] > 127) {
    throw new Error('unexpected ECDSA signature format')
  }
  let rStart = 0
  while (rStart < 32 && raw[rStart] === 0) rStart++
  let r = raw.slice(rStart, 32)
  if (r.length === 0 || r[0] > 127) r = Buffer.concat([Buffer.alloc(1), r])
  let sStart = 32
  while (sStart < 64 && raw[sStart] === 0) sStart++
  let s = raw.slice(sStart, 64)
  if (s.length === 0 || s[0] > 127) s = Buffer.concat([Buffer.alloc(1), s])
  const header = Buffer.from([0x30, r.length + s.length + 4])
  const rHdr = Buffer.from([0x02, r.length])
  const sHdr = Buffer.from([0x02, s.length])
  return Buffer.concat([header, rHdr, r, sHdr, s])
}

async function verifyAccessJwt(token) {
  const parts = String(token).split('.')
  if (parts.length !== 3) throw new Error('malformed JWT')
  const header = b64urlJson(parts[0])
  const payload = b64urlJson(parts[1])
  if (!header || !payload) throw new Error('malformed JWT')
  if (header.alg !== 'ES256') throw new Error('unsupported alg')
  if (!payload.exp || Date.now() / 1000 >= payload.exp) throw new Error('token expired')
  const iss = String(payload.iss || '')
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com\/?$/.test(iss)) {
    throw new Error('untrusted issuer')
  }
  const keys = await getJwks(iss)
  const jwk = keys.find((k) => k.kid === header.kid)
  if (!jwk) throw new Error('unknown kid')
  const key = createPublicKey({ key: jwk, format: 'jwk' })
  const data = Buffer.from(parts[0] + '.' + parts[1])
  const sig = rawSigToDer(Buffer.from(parts[2], 'base64url'))
  const ok = cryptoVerify('sha256', data, key, sig)
  if (!ok) throw new Error('bad signature')
  return payload
}

// ── 代理服务器 ──
const server = http.createServer(async (req, res) => {
  if (process.env.STUDIO_PROXY_INSECURE !== '1') {
    const token = req.headers['cf-access-jwt-assertion']
    try {
      if (!token) throw new Error('missing cf-access-jwt-assertion')
      await verifyAccessJwt(Array.isArray(token) ? token[0] : token)
    } catch (err) {
      console.log('[studio-proxy] REJECTED', req.method, req.url, '-', err.message)
      res.writeHead(403, { 'Content-Type': 'text/plain;charset=UTF-8' })
      res.end('Forbidden\n')
      return
    }
  }

  const headers = { ...req.headers }
  rewriteOrigin(headers)
  delete headers['cf-access-jwt-assertion']
  delete headers['cf-access-device-type']
  delete headers['cf-access-device-id']
  delete headers['cf-ipcountry']

  const proxyReq = http.request(
    {
      host: targetHost,
      port: targetPort,
      method: req.method,
      path: req.url,
      headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers)
      proxyRes.pipe(res)
    },
  )
  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain;charset=UTF-8' })
    }
    res.end('Bad Gateway: ' + err.message)
  })
  req.pipe(proxyReq)
})

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  const mode = process.env.STUDIO_PROXY_INSECURE === '1' ? 'INSECURE (no JWT check)' : 'CF Access JWT required'
  console.log('[studio-proxy] listening on ' + LISTEN_HOST + ':' + LISTEN_PORT +
    ' -> http://' + targetHost + ':' + targetPort + ' (' + mode + ')')
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0))
  })
}

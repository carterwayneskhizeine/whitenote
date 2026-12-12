#!/usr/bin/env node
/**
 * Prisma Studio 反向代理（供 Cloudflare 隧道访问）
 *
 * 背景：
 *   Prisma Studio 0.33 的 HTTP 服务硬编码绑定 127.0.0.1（见 prisma/build/cli.js
 *   中的 cO = "127.0.0.1"），且没有提供 --host 选项，因此：
 *     1. Docker 容器内的 host.docker.internal（指向 docker0 网桥 172.17.0.1）
 *        无法直连，必须做端口转发。
 *     2. Studio 自身带同源检查（Eur 函数）：只要请求带 Origin 头，且 Origin
 *        不是 http://localhost:<port> 或 http://127.0.0.1:<port>，一律返回 403。
 *        浏览器加载 <script type="module"> 时必定发送 Origin，因此公网访问
 *        会白屏（JS 加载被 403 拦截）。
 *
 * 本代理做两件事：
 *   - 监听网桥地址，对外提供可达的端口
 *   - 转发时把 Origin 改写成本机 origin，绕过 Studio 的同源检查
 *
 * 用法：
 *   node scripts/studio-proxy.mjs [--listen 172.17.0.1] [--port 51212] [--target 127.0.0.1:51212]
 */

import http from 'node:http'

const argv = process.argv.slice(2)

function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const LISTEN_HOST = arg('listen', '172.17.0.1')
const LISTEN_PORT = Number(arg('port', '51212'))
const TARGET = arg('target', '127.0.0.1:51212')

const targetHost = TARGET.replace(/^https?:\/\//, '').split(':')[0]
const targetPort = Number(TARGET.replace(/^https?:\/\//, '').split(':')[1] || 51212)

// 与 Studio 的 Eur() 校验保持一致：必须是这两个 origin 之一
const ALLOWED_ORIGINS = new Set([
  `http://localhost:${targetPort}`,
  `http://127.0.0.1:${targetPort}`,
])

function rewriteOrigin(headers) {
  const origin = headers.origin
  if (!origin) return
  // 公网域名的 Origin 不被 Studio 接受，改写为本机 origin
  if (!ALLOWED_ORIGINS.has(origin)) {
    headers.origin = `http://localhost:${targetPort}`
  }
}

const server = http.createServer((req, res) => {
  const headers = { ...req.headers }
  rewriteOrigin(headers)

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
    res.end(`Bad Gateway: ${err.message}`)
  })

  req.pipe(proxyReq)
})

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(
    `[studio-proxy] listening on ${LISTEN_HOST}:${LISTEN_PORT} -> http://${targetHost}:${targetPort} (Origin rewritten)`,
  )
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0))
  })
}

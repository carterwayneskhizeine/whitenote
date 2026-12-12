/**
 * Backfill auto-tags for messages/comments that were created while auto-tagging
 * was silently failing (non-streaming LLM call hit the 120s timeout).
 *
 * Reuses the production queue processors, so workspace enableAutoTag gates,
 * autoTagModel config and post-tag RAG sync all behave exactly like the live app.
 *
 * Run: tsx scripts/backfill-auto-tags.ts [days=30]
 */
import dotenv from "dotenv"

dotenv.config({ path: ".env" })

import prisma from "@/lib/prisma"
import { processAutoTag } from "@/lib/queue/processors/auto-tag"
import { processAutoTagExtended } from "@/lib/queue/processors/auto-tag-extended"

const DAYS = Number(process.argv[2] ?? 30)

async function main() {
  const since = new Date(Date.now() - DAYS * 24 * 3600 * 1000)

  const messages = await prisma.message.findMany({
    where: { createdAt: { gte: since } },
    select: { id: true, authorId: true, workspaceId: true, content: true },
    orderBy: { createdAt: "asc" },
  })
  const tagged = await prisma.messageTag.findMany({ select: { messageId: true } })
  const taggedIds = new Set(tagged.map((t) => t.messageId))

  let msgOk = 0, msgSkip = 0, msgFail = 0
  for (const m of messages) {
    if (!m.content?.trim() || taggedIds.has(m.id) || !m.authorId || !m.workspaceId) {
      msgSkip++
      continue
    }
    try {
      await processAutoTag({ data: { userId: m.authorId, workspaceId: m.workspaceId, messageId: m.id } })
      msgOk++
    } catch (e) {
      msgFail++
      console.error(`[Backfill] message ${m.id} failed:`, (e as Error).message)
    }
  }

  const comments = await prisma.comment.findMany({
    where: { createdAt: { gte: since } },
    select: { id: true, authorId: true, messageId: true, content: true },
    orderBy: { createdAt: "asc" },
  })
  const commentMsgs = await prisma.message.findMany({
    where: { id: { in: comments.map((c) => c.messageId) } },
    select: { id: true, workspaceId: true, authorId: true },
  })
  const msgById = new Map(commentMsgs.map((m) => [m.id, m]))
  const taggedComments = await prisma.commentTag.findMany({ select: { commentId: true } })
  const taggedCommentIds = new Set(taggedComments.map((t) => t.commentId))

  let cmtOk = 0, cmtSkip = 0, cmtFail = 0
  for (const c of comments) {
    const parent = msgById.get(c.messageId)
    // 生产逻辑：AI 机器人评论（authorId 为空）回落到触发用户的身份
    const userId = c.authorId || parent?.authorId
    if (!c.content?.trim() || taggedCommentIds.has(c.id) || !userId || !parent?.workspaceId) {
      cmtSkip++
      continue
    }
    try {
      await processAutoTagExtended({
        data: { userId, workspaceId: parent.workspaceId, commentId: c.id, contentType: "comment" },
      })
      cmtOk++
    } catch (e) {
      cmtFail++
      console.error(`[Backfill] comment ${c.id} failed:`, (e as Error).message)
    }
  }

  console.log(
    `[Backfill] Done (${DAYS}d). messages ok=${msgOk} skip=${msgSkip} fail=${msgFail}; ` +
      `comments ok=${cmtOk} skip=${cmtSkip} fail=${cmtFail}`
  )
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(() => prisma.$disconnect())

import type { Job } from "@/lib/queue/types"
import prisma from "@/lib/prisma"
import { applyAutoTags, applyAutoTagsToComment } from "@/lib/ai/auto-tag"
import { addTask } from "@/lib/queue"

interface AutoTagJobData {
  userId: string
  workspaceId: string
  messageId?: string
  commentId?: string
  contentType: 'message' | 'comment'
}

/**
 * 扩展的自动打标签处理器，同时支持消息和评论
 */
export async function processAutoTagExtended(job: Job<AutoTagJobData>) {
  const { userId, workspaceId, messageId, commentId, contentType } = job.data

  const contentId = messageId || commentId
  if (!contentId) {
    console.error("[AutoTagExtended] No content ID provided")
    return
  }

  console.log(`[AutoTagExtended] Processing ${contentType}: ${contentId}`)

  let authorId: string | null = null

  // 根据类型获取作者
  if (contentType === 'message') {
    const message = await prisma.message.findUnique({
      where: { id: contentId },
      select: { authorId: true },
    })

    if (!message) {
      console.error(`[AutoTagExtended] Message not found: ${contentId}`)
      return
    }

    authorId = message.authorId
  } else {
    const comment = await prisma.comment.findUnique({
      where: { id: contentId },
      select: { authorId: true },
    })

    if (!comment) {
      console.error(`[AutoTagExtended] Comment not found: ${contentId}`)
      return
    }

    authorId = comment.authorId
  }

  // 对于系统生成的内容（如 AI 评论，无 authorId），使用任务中提供的 userId
  // userId 是消息作者（触发 AI 回复的用户）
  const targetUserId = authorId || userId

  // 获取 Workspace 配置
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { enableAutoTag: true },
  })

  // 获取用户配置（用于获取 autoTagModel）
  const config = await prisma.aiConfig.findUnique({
    where: { userId: targetUserId },
  })

  if (!workspace?.enableAutoTag) {
    console.log(`[AutoTagExtended] Auto-tagging disabled for workspace: ${workspaceId}`)
    // 即使未启用自动打标签，也要同步到 RAGFlow
    await addTask("sync-rag", {
      userId: targetUserId,
      workspaceId,
      messageId: contentId,
      contentType,
    })
    return
  }

  // 调用自动打标签（消息与评论共用 @/lib/ai/auto-tag 的实现，均支持图片）
  try {
    const autoTagModel = config?.autoTagModel

    if (contentType === 'message') {
      await applyAutoTags(targetUserId, contentId, autoTagModel)
    } else {
      await applyAutoTagsToComment(targetUserId, contentId, autoTagModel)
    }

    console.log(`[AutoTagExtended] Completed for ${contentType}: ${contentId}`)

    // 打完标签后，触发 RAGFlow 同步（确保标签被包含）
    try {
      await addTask("sync-rag", {
        userId: targetUserId,
        workspaceId,
        messageId: contentId,
        contentType,
      })
      console.log(`[AutoTagExtended] Triggered sync-ragflow job for ${contentType}: ${contentId}`)
    } catch (error) {
      console.error(`[AutoTagExtended] Failed to trigger sync-ragflow:`, error)
    }
  } catch (error) {
    console.error(`[AutoTagExtended] Failed for ${contentType} ${contentId}:`, error)
    // 抛出让上层 processor 与队列的重试机制生效（此前错误被吞掉）
    throw error
  }
}

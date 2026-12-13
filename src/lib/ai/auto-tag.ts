import { readFile, stat } from "fs/promises"
import { basename, extname, join } from "path"
import { existsSync } from "fs"
import { getAiConfig } from "./config"
import { callOpenAI, type ChatContentPart } from "./openai"
import prisma from "@/lib/prisma"
import { batchUpsertTags, connectTagsToMessage } from "@/lib/tag-utils"

/** 每条内容最多送 4 张图给打标签模型，避免多图请求过大 */
const MAX_IMAGES = 4
/** 单张图片超过 5MB 跳过（base64 后请求体过大，部分 provider 直接拒绝） */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
/** 提示词里正文截断长度，防止超长帖撑爆上下文 */
const MAX_PROMPT_TEXT = 4000

const IMAGE_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
}

function getUploadDir(): string {
  if (process.env.UPLOAD_DIR) return process.env.UPLOAD_DIR
  // 与 /api/media 路由保持一致：默认为项目根目录下 data/uploads
  return join(process.cwd(), "data", "uploads")
}

/**
 * 把本地上传的媒体 URL（/api/media/<name>）转成 base64 data URI。
 * 返回 null 表示该图片无法使用（非本地上传、文件缺失、格式不支持、过大）。
 * basename() 防路径穿越，与 /api/media 路由的防护一致。
 */
async function loadImageDataUri(url: string): Promise<string | null> {
  const match = /^\/api\/media\/([^/?#]+)/.exec(url)
  if (!match) return null // 外链图片暂不支持

  const name = basename(decodeURIComponent(match[1]))
  if (!name || name.startsWith(".")) return null

  const mime = IMAGE_MIME[extname(name).toLowerCase()]
  if (!mime) return null

  const filePath = join(getUploadDir(), name)
  if (!existsSync(filePath)) {
    console.warn(`[AutoTag] Image file missing on disk, skipping: ${name}`)
    return null
  }

  try {
    const info = await stat(filePath)
    if (info.size > MAX_IMAGE_BYTES) {
      console.warn(
        `[AutoTag] Image too large (${info.size}B > ${MAX_IMAGE_BYTES}B), skipping: ${name}`
      )
      return null
    }
    const buf = await readFile(filePath)
    return `data:${mime};base64,${buf.toString("base64")}`
  } catch (error) {
    console.error(`[AutoTag] Failed to read image ${name}:`, error)
    return null
  }
}

/** 批量加载图片，失败的单张跳过，超出上限的丢弃 */
async function loadImageParts(mediaUrls: string[]): Promise<ChatContentPart[]> {
  const parts: ChatContentPart[] = []
  for (const url of mediaUrls.slice(0, MAX_IMAGES)) {
    const dataUri = await loadImageDataUri(url)
    if (dataUri) {
      parts.push({ type: "image_url", image_url: { url: dataUri } })
    }
  }
  return parts
}

/**
 * 剥离 TipTap HTML 标签和空白实体，得到纯文本。
 * 空帖子（只有 <p>&nbsp;</p> 之类）会得到空字符串。
 */
function toPlainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export interface GenerateTagsInput {
  /** 消息/评论的正文（可以是 TipTap HTML） */
  textContent: string
  /** 本地媒体 URL 列表（/api/media/<name>），仅图片可用 */
  mediaUrls: string[]
}

/**
 * 调用 AI 生成 1-3 个标签（不落库）。
 * 有图片时以 OpenAI 兼容多模态格式把图片一并送给模型；
 * 正文与图片都为空时直接返回空数组，不再让模型对着空内容幻觉标签。
 */
export async function generateTags(
  userId: string,
  model: string | undefined,
  input: GenerateTagsInput
): Promise<string[]> {
  const plainText = toPlainText(input.textContent)
  const imageParts = await loadImageParts(input.mediaUrls)
  const hasText = plainText.length > 0
  const hasImages = imageParts.length > 0

  if (!hasText && !hasImages) {
    return []
  }

  // 如果未指定模型，使用配置中的 autoTagModel
  const config = await getAiConfig(userId)
  const modelToUse = model || config.autoTagModel || "gpt-3.5-turbo"

  const bodyText = hasText ? plainText.slice(0, MAX_PROMPT_TEXT) : ""
  const truncated = hasText && plainText.length > MAX_PROMPT_TEXT

  const prompt = hasImages
    ? `分析以下内容${hasText ? "（正文与图片）" : "（图片）"}，提取 1-3 个核心关键词作为标签。
标签要求：
1. 使用英文或中文
2. 简洁明了（每个标签 2-15 个字符）
3. 能够代表内容的核心主题${hasImages ? "\n4. 图片是内容的重要部分，请结合图片内容判断主题" : ""}
5. 以 JSON 数组格式返回，例如：["React", "前端", "学习"]

${hasText ? `正文内容：\n${bodyText}${truncated ? "\n（正文过长，已截断）" : ""}\n\n` : ""}请只返回 JSON 数组，不要包含其他解释文字。`
    : `分析以下文本内容，提取 1-3 个核心关键词作为标签。
标签要求：
1. 使用英文或中文
2. 简洁明了（每个标签 2-15 个字符）
3. 能够代表内容的核心主题
4. 以 JSON 数组格式返回，例如：["React", "前端", "学习"]

文本内容：
${bodyText}${truncated ? "\n（正文过长，已截断）" : ""}

请只返回 JSON 数组，不要包含其他解释文字。`

  const userContent: string | ChatContentPart[] = hasImages
    ? [{ type: "text", text: prompt }, ...imageParts]
    : prompt

  const response = await callOpenAI({
    userId,
    messages: [
      {
        role: "system",
        content: hasImages
          ? "你是一个专业的内容标签生成助手，擅长从文本和图片中提取核心关键词。"
          : "你是一个专业的文本标签生成助手，擅长从文本中提取核心关键词。",
      },
      { role: "user", content: userContent },
    ],
    model: modelToUse,
  })

  return parseTagsResponse(response)
}

/** 解析 AI 返回的标签 JSON（兼容 Markdown 代码块包裹） */
function parseTagsResponse(response: string): string[] {
  let tags: string[] = []
  try {
    const cleaned = response.trim()
    // 提取 JSON 数组部分（去除可能的 Markdown 代码块标记）
    const jsonMatch = cleaned.match(/\[[\s\S]*\]/)
    if (jsonMatch) {
      tags = JSON.parse(jsonMatch[0])
    } else {
      tags = JSON.parse(cleaned)
    }

    // 确保是数组
    if (!Array.isArray(tags)) {
      throw new Error("Response is not an array")
    }

    // 过滤无效标签
    tags = tags.filter(
      (tag) => typeof tag === "string" && tag.trim().length > 0
    )
  } catch {
    // 如果 JSON 解析失败，尝试提取类似标签的文本
    console.error("[AutoTag] Failed to parse AI response:", response)
    const hashtagRegex = /#?([一-龥a-zA-Z0-9_]{2,15})/g
    const matches = response.match(hashtagRegex)
    if (matches) {
      tags = matches.map((m) => m.replace("#", ""))
    } else {
      tags = []
    }
  }

  // 限制标签数量
  return tags.slice(0, 3)
}

/**
 * 自动为消息生成标签
 * @param userId 用户 ID（用于读取 AI 配置）
 * @param messageId 消息 ID
 * @param model 可选：指定使用的模型（如果未指定则使用配置中的 autoTagModel）
 */
export async function applyAutoTags(
  userId: string,
  messageId: string,
  model?: string
) {
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: { content: true, authorId: true, medias: { where: { type: "image" } } },
  })

  if (!message) {
    console.error(`[AutoTag] Message not found: ${messageId}`)
    return
  }

  const tags = await generateTags(userId, model, {
    textContent: message.content,
    mediaUrls: message.medias.map((m) => m.url),
  })

  if (tags.length === 0) {
    console.log(`[AutoTag] No tags extracted for message: ${messageId}`)
    return
  }

  console.log(`[AutoTag] Extracted tags for ${messageId}:`, tags)

  // 批量创建或关联标签（优化：将 N+1 查询减少到最多 3 次查询）
  const tagIds = await batchUpsertTags(tags)
  await connectTagsToMessage(messageId, tagIds)

  console.log(`[AutoTag] Successfully applied tags to message: ${messageId}`)
}

/**
 * 自动为评论生成标签（与消息共用标签生成逻辑，关联到评论）
 */
export async function applyAutoTagsToComment(
  userId: string,
  commentId: string,
  model?: string
) {
  const comment = await prisma.comment.findUnique({
    where: { id: commentId },
    select: { content: true, medias: { where: { type: "image" } } },
  })

  if (!comment) {
    console.error(`[AutoTag] Comment not found: ${commentId}`)
    return
  }

  const tags = await generateTags(userId, model, {
    textContent: comment.content,
    mediaUrls: comment.medias.map((m) => m.url),
  })

  if (tags.length === 0) {
    console.log(`[AutoTag] No tags extracted for comment: ${commentId}`)
    return
  }

  console.log(`[AutoTag] Extracted tags for comment ${commentId}:`, tags)

  const tagIds = await batchUpsertTags(tags)
  await prisma.commentTag.createMany({
    data: tagIds.map((tagId) => ({ commentId, tagId })),
  })

  console.log(`[AutoTag] Successfully applied tags to comment: ${commentId}`)
}

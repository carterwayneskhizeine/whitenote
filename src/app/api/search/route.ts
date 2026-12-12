import { requireAuth, AuthError } from "@/lib/api-auth"
import prisma from "@/lib/prisma"
import { getPaginationParams } from "@/lib/validation"
import { NextRequest } from "next/server"
import { getAiConfig } from "@/lib/ai/config"
import { getEmbedding } from "@/lib/ai/embedding"
import { searchChunks, getVecDimension } from "@/lib/ai/vec-store"
import { stripMentions } from "@/lib/ai/rag"
import type { Prisma } from "@prisma/client"

const MAX_SEARCH_HISTORY = 10
// RRF 融合常数：第 r 名贡献 1/(K+r)，K 越大各排名间差距越平滑
const RRF_K = 60
const SEMANTIC_TOPK_PER_WORKSPACE = 20

/**
 * 文本搜索和语义搜索返回完全相同的关联结构，UI 才能无差别渲染。
 */
const messageInclude: Prisma.MessageInclude = {
  author: { select: { id: true, name: true, avatar: true } },
  tags: {
    include: {
      tag: { select: { id: true, name: true, color: true } },
    },
  },
  _count: { select: { comments: true } },
}

const commentInclude: Prisma.CommentInclude = {
  author: { select: { id: true, name: true, avatar: true } },
  message: {
    select: {
      id: true,
      content: true,
      author: {
        select: { id: true, name: true, avatar: true },
      },
    },
  },
  parent: {
    select: {
      id: true,
      content: true,
      author: {
        select: { id: true, name: true, avatar: true },
      },
    },
  },
  tags: {
    include: {
      tag: { select: { id: true, name: true, color: true } },
    },
  },
}

/**
 * 保存搜索历史，最多保留10条
 */
async function saveSearchHistory(query: string, userId: string) {
  // 检查是否已存在相同的查询（按用户隔离，历史不跨用户共享）
  const existing = await prisma.searchHistory.findFirst({
    where: { query, userId },
    orderBy: { createdAt: "desc" },
  })

  // 如果存在相同查询，删除旧的
  if (existing) {
    await prisma.searchHistory.delete({ where: { id: existing.id } })
  }

  // 创建新的搜索历史
  await prisma.searchHistory.create({ data: { query, userId } })

  // 如果超过限制，删除最旧的记录
  const count = await prisma.searchHistory.count({ where: { userId } })
  if (count > MAX_SEARCH_HISTORY) {
    const oldestRecords = await prisma.searchHistory.findMany({
      orderBy: { createdAt: "asc" },
      take: count - MAX_SEARCH_HISTORY,
      select: { id: true },
    })
    await prisma.searchHistory.deleteMany({
      where: {
        id: { in: oldestRecords.map((r) => r.id) },
      },
    })
  }
}

type SearchType = "message" | "comment"

// 用 Prisma 从 include 推导精确的行类型，杜绝 any，也保证两种检索通道返回结构一致
type MessageRow = Prisma.MessageGetPayload<{ include: typeof messageInclude }>
type CommentRow = Prisma.CommentGetPayload<{ include: typeof commentInclude }>
type SearchRow = MessageRow | CommentRow

interface FusionEntry {
  item: SearchRow & { type: SearchType }
  rrfScore: number
  viaText: boolean
  viaSemantic: boolean
}

/**
 * RRF 融合：每个列表里第 i 名贡献 1/(K+i+1)。
 * 关键词命中和语义命中分别排名计分，双命中自然排在最前。
 * 同分时按创建时间倒序（保持旧行为作为兜底排序）。
 */
function fuseResults(
  textItems: Array<{ key: string; item: FusionEntry["item"] }>,
  semanticItems: Array<{ key: string; item: FusionEntry["item"] }>,
): Array<{ item: FusionEntry["item"]; matchedVia: "keyword" | "semantic" | "both"; score: number }> {
  const map = new Map<string, FusionEntry>()

  const add = (
    list: Array<{ key: string; item: FusionEntry["item"] }>,
    field: "viaText" | "viaSemantic",
  ) => {
    list.forEach(({ key, item }, i) => {
      const existing = map.get(key)
      const contribution = 1 / (RRF_K + i + 1)
      if (existing) {
        existing.rrfScore += contribution
        existing[field] = true
      } else {
        map.set(key, {
          item,
          rrfScore: contribution,
          viaText: field === "viaText",
          viaSemantic: field === "viaSemantic",
        })
      }
    })
  }

  add(textItems, "viaText")
  add(semanticItems, "viaSemantic")

  const fused = Array.from(map.values())
  fused.sort((a, b) => {
    if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore
    return new Date(b.item.createdAt).getTime() - new Date(a.item.createdAt).getTime()
  })

  return fused.map(({ item, rrfScore, viaText, viaSemantic }) => ({
    item,
    matchedVia: viaText && viaSemantic ? "both" : viaSemantic ? "semantic" : "keyword",
    score: Math.round(rrfScore * 10000) / 10000,
  }))
}

/**
 * 语义检索：对用户所有 workspace 的向量表做 KNN。
 * 只读，不做任何建表/重建——维度不匹配的 workspace 直接跳过，
 * 因为 ensureVecTable 在维度不一致时会 drop 重建，搜索不应有这种副作用。
 * 任何失败都只降级为纯文本搜索，不影响搜索主流程。
 */
async function semanticSearch(
  userId: string,
  query: string,
  searchType: "all" | "messages" | "comments",
  limit: number,
): Promise<Array<{ key: string; item: FusionEntry["item"] }>> {
  const config = await getAiConfig(userId)
  const embeddingBaseUrl = config.embeddingBaseUrl || "https://api.siliconflow.cn/v1"
  const embeddingModel = config.embeddingModel || "Qwen/Qwen3-Embedding-4B"
  if (!config.embeddingApiKey) return []

  const workspaces = await prisma.workspace.findMany({
    where: { userId },
    select: { id: true },
  })
  if (workspaces.length === 0) return []

  // 提及词是 AI 触发开关，不是查询内容，索引时已剥掉，查询同样剥掉
  const cleanedQuery = stripMentions(query)
  if (!cleanedQuery) return []

  const queryEmbedding = await getEmbedding(cleanedQuery, {
    baseUrl: embeddingBaseUrl,
    apiKey: config.embeddingApiKey,
    model: embeddingModel,
  })

  const topK = Math.max(limit, SEMANTIC_TOPK_PER_WORKSPACE)
  // key -> 1 - distance（相似度，越大越相关）
  const hits = new Map<string, { contentId: string; contentType: SearchType; score: number }>()

  for (const ws of workspaces) {
    const dim = getVecDimension(ws.id)
    if (!dim || dim !== queryEmbedding.length) {
      // 该 workspace 没建过索引，或向量维度与当前 embedding 模型不一致（如换过模型），
      // 直接跳过，等下一次 reindex 重建后再参与语义搜索
      continue
    }
    const chunks = searchChunks(ws.id, queryEmbedding, topK)
    for (const chunk of chunks) {
      if (searchType !== "all" && chunk.contentType !== (searchType === "messages" ? "message" : "comment")) {
        continue
      }
      const score = 1 - chunk.distance
      const existing = hits.get(chunk.contentId)
      if (!existing || score > existing.score) {
        hits.set(chunk.contentId, {
          contentId: chunk.contentId,
          contentType: chunk.contentType as SearchType,
          score,
        })
      }
    }
  }

  if (hits.size === 0) return []

  const messageIds: string[] = []
  const commentIds: string[] = []
  for (const hit of hits.values()) {
    if (hit.contentType === "message") messageIds.push(hit.contentId)
    else commentIds.push(hit.contentId)
  }

  // 与文本搜索同构的完整记录；authorId 过滤保持"只搜本人内容"的可见性语义
  const [messages, comments] = await Promise.all([
    messageIds.length
      ? prisma.message.findMany({
          where: { id: { in: messageIds }, authorId: userId },
          include: messageInclude,
        })
      : Promise.resolve([]),
    commentIds.length
      ? prisma.comment.findMany({
          where: { id: { in: commentIds }, authorId: userId },
          include: commentInclude,
        })
      : Promise.resolve([]),
  ])

  const items = new Map<string, { key: string; item: FusionEntry["item"] }>()
  for (const m of messages) {
    items.set(m.id, { key: `message:${m.id}`, item: { ...m, type: "message" } })
  }
  for (const c of comments) {
    items.set(c.id, { key: `comment:${c.id}`, item: { ...c, type: "comment" } })
  }

  // 按语义相似度从高到低作为 semantic 列表的排名顺序
  const ordered = Array.from(hits.values())
    .sort((a, b) => b.score - a.score)
    .map((hit) => items.get(hit.contentId))
    .filter((v): v is { key: string; item: FusionEntry["item"] } => !!v)

  return ordered
}

/**
 * GET /api/search
 * 混合搜索：关键词（LIKE 包含匹配）+ 语义（sqlite-vec 向量检索），RRF 融合排序
 *
 * 查询参数:
 * - q: 搜索关键词
 * - saveHistory: 是否保存搜索历史 (默认 true)
 * - history: 是否返回搜索历史 (默认 false)
 * - type: 搜索类型 (all/messages/comments，默认 all)
 * - semantic: 是否启用语义搜索 (默认 true；未配置 embedding 时自动降级为纯文本)
 */
export async function GET(request: NextRequest) {
  try {
    const session = await requireAuth()
    const searchParams = request.nextUrl.searchParams
    const query = searchParams.get("q")
    const saveHistory = searchParams.get("saveHistory") !== "false"
    const returnHistory = searchParams.get("history") === "true"
    const rawType = searchParams.get("type")
    const type: "all" | "messages" | "comments" =
      rawType === "messages" || rawType === "comments" ? rawType : "all"
    const semanticEnabled = searchParams.get("semantic") !== "false"

    // 返回搜索历史（仅当前用户的）
    if (returnHistory) {
      const history = await prisma.searchHistory.findMany({
        where: { userId: session.user.id },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: {
          id: true,
          query: true,
          createdAt: true,
        },
      })
      return Response.json({ data: history })
    }

    if (!query || query.trim() === "") {
      return Response.json({ error: "Query is required" }, { status: 400 })
    }

    const { page, limit, skip } = getPaginationParams(request)

    // 保存搜索历史（仅在明确要求时记录）
    if (saveHistory) {
      await saveSearchHistory(query.trim(), session.user.id)
    }

    const searchInMessages = type === "all" || type === "messages"
    const searchInComments = type === "all" || type === "comments"

    // 并行搜索消息和评论（总数由融合后的去重列表得出，不再单独 count）
    const [messages, comments] = await Promise.all([
      // 搜索消息
      searchInMessages
        ? prisma.message.findMany({
            where: {
              authorId: session.user.id,
              content: {
                contains: query.trim(),
              },
            },
            include: messageInclude,
            orderBy: { createdAt: "desc" },
          })
        : [],
      // 搜索评论
      searchInComments
        ? prisma.comment.findMany({
            where: {
              authorId: session.user.id,
              content: {
                contains: query.trim(),
              },
            },
            include: commentInclude,
            orderBy: { createdAt: "desc" },
          })
        : [],
    ])

    // 文本结果：时间倒序（与旧行为一致），作为 RRF 的关键词排名列表
    const textItems: Array<{ key: string; item: FusionEntry["item"] }> = [
      ...messages.map((m) => ({ key: `message:${m.id}`, item: { ...m, type: "message" as const } })),
      ...comments.map((c) => ({ key: `comment:${c.id}`, item: { ...c, type: "comment" as const } })),
    ]

    // 语义结果：失败降级为纯文本，不影响搜索可用性
    let semanticItems: Array<{ key: string; item: FusionEntry["item"] }> = []
    let semanticOk = false
    if (semanticEnabled) {
      try {
        semanticItems = await semanticSearch(session.user.id, query.trim(), type, limit)
        semanticOk = true
      } catch (error) {
        console.warn("[Search] Semantic search failed, falling back to text-only:", error instanceof Error ? error.message : error)
      }
    }

    const fused = fuseResults(textItems, semanticItems)

    const total = fused.length
    const paginatedResults = fused.slice(skip, skip + limit).map(({ item, matchedVia, score }) => ({
      ...item,
      matchedVia,
      score,
    }))

    return Response.json({
      data: paginatedResults,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        messageCount: fused.filter((e) => e.item.type === "message").length,
        commentCount: fused.filter((e) => e.item.type === "comment").length,
        semantic: semanticOk,
        semanticCount: semanticItems.length,
      },
    })
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ error: error.message }, { status: 401 })
    }
    throw error
  }
}

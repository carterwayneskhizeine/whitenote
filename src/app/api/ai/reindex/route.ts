import { requireAuth, AuthError } from "@/lib/api-auth"
import { reindexWorkspace } from "@/lib/ai/rag"
import prisma from "@/lib/prisma"
import { NextRequest } from "next/server"

export const runtime = 'nodejs'

/**
 * POST /api/ai/reindex
 * Full reindex of workspace content into sqlite-vec
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireAuth()
    const body = await request.json()
    const { workspaceId } = body

    if (!workspaceId || typeof workspaceId !== "string") {
      return Response.json({ error: "workspaceId is required" }, { status: 400 })
    }

    // Tenancy: only the workspace owner may re-index its content. Without this
    // check any authenticated user could index (and then search) an arbitrary
    // workspace's private messages with their own embedding config.
    const workspace = await prisma.workspace.findFirst({
      where: { id: workspaceId, userId: session.user.id },
      select: { id: true },
    })
    if (!workspace) {
      return Response.json({ error: "Workspace not found" }, { status: 404 })
    }

    const result = await reindexWorkspace(session.user.id, workspaceId)
    return Response.json({ data: result })
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ error: error.message }, { status: 401 })
    }
    console.error("[Reindex] Error:", error)
    return Response.json(
      { error: error instanceof Error ? error.message : "Reindex failed" },
      { status: 500 }
    )
  }
}

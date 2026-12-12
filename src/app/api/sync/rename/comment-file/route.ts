import { requireAuth, AuthError } from "@/lib/api-auth"
import { renameCommentFile, isValidSyncEntryName } from "@/lib/sync-utils"
import prisma from "@/lib/prisma"
import { NextRequest } from "next/server"

/**
 * POST /api/sync/rename/comment-file
 * Rename a comment file
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireAuth()

    const body = await request.json()
    const { workspaceId, commentId, newFileName } = body

    if (!workspaceId || typeof workspaceId !== "string" || !commentId || !newFileName) {
      return Response.json({ error: "workspaceId, commentId, and newFileName are required" }, { status: 400 })
    }

    // Validate new file name (it is joined into filesystem paths downstream)
    if (!isValidSyncEntryName(newFileName)) {
      return Response.json(
        { error: "newFileName must be a non-empty string without path separators or leading dots" },
        { status: 400 }
      )
    }

    // Tenancy: only the workspace owner may rename its synced files
    const workspace = await prisma.workspace.findFirst({
      where: { id: workspaceId, userId: session.user.id },
      select: { id: true },
    })
    if (!workspace) {
      return Response.json({ error: "Workspace not found" }, { status: 404 })
    }

    // Ensure .md extension
    const finalFileName = newFileName.trim().endsWith('.md')
      ? newFileName.trim()
      : `${newFileName.trim()}.md`

    const success = await renameCommentFile(workspaceId, commentId, finalFileName)

    if (success) {
      return Response.json({
        success: true,
        message: `Comment file renamed to ${finalFileName}`
      })
    } else {
      return Response.json({ error: "Failed to rename comment file" }, { status: 500 })
    }
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ error: error.message }, { status: 401 })
    }
    console.error("Failed to rename comment file:", error)
    return Response.json({ error: "Failed to rename comment file" }, { status: 500 })
  }
}

import { requireAuth, AuthError } from "@/lib/api-auth"
import { renameCommentFolder, isValidSyncEntryName } from "@/lib/sync-utils"
import prisma from "@/lib/prisma"
import { NextRequest } from "next/server"

/**
 * POST /api/sync/rename/comment-folder
 * Rename a comment folder
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireAuth()

    const body = await request.json()
    const { workspaceId, commentId, newFolderName } = body

    if (!workspaceId || typeof workspaceId !== "string" || !commentId || !newFolderName) {
      return Response.json({ error: "workspaceId, commentId, and newFolderName are required" }, { status: 400 })
    }

    // Validate new folder name (it is joined into filesystem paths downstream)
    if (!isValidSyncEntryName(newFolderName)) {
      return Response.json(
        { error: "newFolderName must be a non-empty string without path separators or leading dots" },
        { status: 400 }
      )
    }

    // Tenancy: only the workspace owner may rename its synced folders
    const workspace = await prisma.workspace.findFirst({
      where: { id: workspaceId, userId: session.user.id },
      select: { id: true },
    })
    if (!workspace) {
      return Response.json({ error: "Workspace not found" }, { status: 404 })
    }

    const success = await renameCommentFolder(workspaceId, commentId, newFolderName.trim())

    if (success) {
      return Response.json({
        success: true,
        message: `Comment folder renamed to ${newFolderName}`
      })
    } else {
      return Response.json({ error: "Failed to rename comment folder" }, { status: 500 })
    }
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ error: error.message }, { status: 401 })
    }
    console.error("Failed to rename comment folder:", error)
    return Response.json({ error: "Failed to rename comment folder" }, { status: 500 })
  }
}

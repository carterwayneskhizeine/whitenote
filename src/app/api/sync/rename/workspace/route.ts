import { requireAuth, AuthError } from "@/lib/api-auth"
import { renameWorkspaceFolder, isValidSyncEntryName } from "@/lib/sync-utils"
import prisma from "@/lib/prisma"
import { NextRequest } from "next/server"

/**
 * POST /api/sync/rename/workspace
 * Rename a workspace folder
 */
export async function POST(request: NextRequest) {
  try {
    const session = await requireAuth()

    const body = await request.json()
    const { workspaceId, newFolderName } = body

    if (!workspaceId || typeof workspaceId !== "string" || !newFolderName) {
      return Response.json({ error: "workspaceId and newFolderName are required" }, { status: 400 })
    }

    // Validate new folder name (it is joined into filesystem paths downstream)
    if (!isValidSyncEntryName(newFolderName)) {
      return Response.json(
        { error: "newFolderName must be a non-empty string without path separators or leading dots" },
        { status: 400 }
      )
    }

    // Tenancy: only the workspace owner may rename its synced folder
    const workspace = await prisma.workspace.findFirst({
      where: { id: workspaceId, userId: session.user.id },
      select: { id: true },
    })
    if (!workspace) {
      return Response.json({ error: "Workspace not found" }, { status: 404 })
    }

    const success = await renameWorkspaceFolder(workspaceId, newFolderName.trim())

    if (success) {
      return Response.json({
        success: true,
        message: `Workspace folder renamed to ${newFolderName}`
      })
    } else {
      return Response.json({ error: "Failed to rename workspace folder" }, { status: 500 })
    }
  } catch (error) {
    if (error instanceof AuthError) {
      return Response.json({ error: error.message }, { status: 401 })
    }
    console.error("Failed to rename workspace folder:", error)
    return Response.json({ error: "Failed to rename workspace folder" }, { status: 500 })
  }
}

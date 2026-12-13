/**
 * 一次性维护脚本：删除某条消息的现有标签关联后重新自动打标签。
 * 用法: pnpm exec tsx scripts/retag-message.ts <messageId>
 */
import prisma from "../src/lib/prisma"
import { applyAutoTags } from "../src/lib/ai/auto-tag"

async function main() {
  const messageId = process.argv[2]
  if (!messageId) {
    console.error("Usage: tsx scripts/retag-message.ts <messageId>")
    process.exit(1)
  }

  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: { authorId: true, medias: { select: { url: true, type: true } } },
  })
  if (!message) {
    console.error(`Message not found: ${messageId}`)
    process.exit(1)
  }
  if (!message.authorId) {
    console.error("Message has no author (system message); cannot pick AI config")
    process.exit(1)
  }

  console.log(`Media attached:`, message.medias)

  const removed = await prisma.messageTag.deleteMany({ where: { messageId } })
  console.log(`Removed ${removed.count} old tag links`)

  await applyAutoTags(message.authorId, messageId)
}

main()
  .then(() => prisma.$disconnect())
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })

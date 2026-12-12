# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

WhiteNote is a collaborative social media platform with AI-enhanced features, combining Twitter/X-style microblogging with workspace organization and real-time collaboration. The application uses a multi-service architecture with Next.js (App Router), SQLite with Prisma, Socket.IO for real-time updates, and RAGFlow integration for AI capabilities.

## Development Commands

### Starting Development (requires 2 terminals)

```bash
# Terminal 1 - Build Next.js (required first)
# If build fails with "Module not found" errors, run these commands first:
rm -rf node_modules .next
pnpm install
pnpm prisma generate
pnpm build

# Terminal 2 - Start development server on http://localhost:3077
# Worker is automatically started via instrumentation.ts
pnpm dev
```

### 端口约定

本项目固定使用 **3077** 端口。端口在三处定义，缺一不可：

| 位置 | 内容 | 作用 |
|------|------|------|
| `package.json` → `scripts.dev` | `next dev --webpack -p 3077` | `pnpm dev` 的默认端口 |
| `.env` → `PORT` | `PORT=3077` | `pnpm start` (server.ts) 读取的端口 |
| `server.ts` | `process.env.PORT \|\| "3077"` | `.env` 缺失时的兜底值 |

`example.env` 是 `.env` 的模板副本，两者端口保持一致。修改端口时三处一起改。

### 在 tmux 中常驻运行（VPS 部署）

```bash
# 启动（会话名固定为 whitenote，日志落到 logs/dev.log）
tmux new-session -d -s whitenote -c /root/Code/whitenote
tmux send-keys -t whitenote 'pnpm dev 2>&1 | tee logs/dev.log' Enter

# 查看实时输出
tmux capture-pane -t whitenote -p

# 改完代码后重启（Ctrl-C 停掉前台进程，再重新 send-keys 启动）
tmux send-keys -t whitenote C-c
tmux send-keys -t whitenote 'pnpm dev 2>&1 | tee logs/dev.log' Enter

# 停止
tmux kill-session -t whitenote
```

`.env` 为本地文件且被 `.gitignore` 忽略，包含 `NEXTAUTH_SECRET` / `ENCRYPTION_KEY` 等凭据，不要提交。

### Production

```bash
pnpm start          # Start production server (NODE_ENV=production)
```

### Android APK (Capacitor WebView shell)

The APK is a thin Capacitor shell that loads the live site
(`https://whitenote.goldierill.com`); web changes ship without reinstalling
the APK.

```bash
pnpm exec cap sync android                  # after changing capacitor.config.ts or mobile-www/
python3 scripts/generate-android-icons.py   # only after logo/branding changes
cd android && ./gradlew assembleRelease     # artifact: android/app/build/outputs/apk/release/app-release.apk
```

- Config: `capacitor.config.ts` (appId `top.goldierill.whitenote`); offline
  placeholder page in `mobile-www/`.
- `android/app/src/main/java/.../MainActivity.java` adds pull-to-refresh
  (SwipeRefreshLayout wraps the WebView → `reload()`, only at scroll top) and
  keeps the splash logo until the remote page finishes loading (15s timeout).
- Signing: `android/whitenote.keystore` + `android/keystore.properties`
  (gitignored; backup copies live in `/root/apk-keystores/` on light-node-01).
  Upgrades must be signed with this same key and bump `versionCode` in
  `android/app/build.gradle`. Losing the keystore forces uninstall/reinstall.
- Requires JDK 21 + Android SDK (`/root/Android/Sdk` on light-node-01).

### Database Operations

```bash
pnpm prisma db push         # Push schema changes to database
pnpm prisma db seed         # Run seed script (creates built-in templates and AI commands)
pnpm prisma studio          # Open Prisma Studio database UI
pnpm prisma generate        # Generate Prisma client (usually automatic)

# Reset database completely (deletes all data)
rm -f prisma/dev.db
pnpm prisma db push
pnpm prisma db seed
```

### Other Commands

```bash
pnpm seed:ai-commands      # Seed AI commands only
pnpm lint                  # Run ESLint
```

## Architecture

### Multi-Service Structure

The application consists of two main services:

1. **Next.js App** (`server.ts`): Main web server with App Router architecture
2. **Socket.IO Server**: Integrated into the main server for real-time messaging

Note: Background worker is automatically started via `instrumentation.ts` when the app boots, handling scheduled tasks and background jobs.

### Workspace-Centric Design

- Users can create multiple workspaces
- Each workspace has independent RAGFlow AI configurations
- Messages are scoped to workspaces
- AI features (auto-tagging) are configured per workspace
- Default workspace is automatically created for new users

### AI Integration Layers

The platform has four AI integration layers:

1. **Detection Layer**: AI mention detection (`@goldierill` or `@ragflow`) in messages triggers automated responses
2. **RAG Layer**: Knowledge base chat integration with RAGFlow
3. **Command Layer**: Pre-defined AI commands stored in database (seeded via `prisma/seed-ai-commands.ts`)
4. **Automated Layer**: Background tasks for auto-tagging

### Real-Time Features

Socket.IO integration (`src/lib/socket/`) handles:
- Message creation, editing, and deletion broadcasts
- Comment and reply notifications
- Real-time collaboration features

### Content Management

- **TipTap Editor**: Rich text editing with markdown support (`src/components/InputMachine.tsx`)
- **Media Handling**: Custom upload API supports images (jpg, png, webp) and videos (mp4, mov) with 100MB limit
- **Message Versioning**: Edit history tracking in database
- **Tag System**: Auto-tagging via AI, manual tags
- **Social Features**: Retweets/quotes, nested comments, starring, pinning

### Background Job Processing

Simple in-process queue (`src/lib/queue/`) for:
- AI-powered auto-tagging
- Async media processing
- RAGFlow sync tasks
- Workspace and message creation from files

Note: Cron tasks (like daily briefings) have been removed. FileWatcher is disabled by default - use manual sync via `/api/sync/import-all` instead.

## Key Directories

```
src/
├── app/                    # Next.js App Router
│   ├── api/               # API routes (auth, messages, media)
│   ├── page.tsx           # 首页 (Home page)
│   ├── status/[id]/       # 帖子详情页面 (Message detail page)
│   │   ├── page.tsx       # 帖子详情页
│   │   ├── reply/page.tsx # 移动端回复页面 (Mobile reply page)
│   │   └── comment/[commentId]/
│   │       ├── page.tsx   # 评论详情页 (Comment detail page)
│   │       └── reply/page.tsx # 移动端评论回复页面 (Mobile comment reply page)
│   ├── retweet/page.tsx   # 移动端转发页面 (Mobile retweet page)
│   ├── share/[id]/        # 公开分享页面 (Public share page)
│   └── [workspace]/       # Workspace-scoped pages
├── components/            # React components
│   ├── InputMachine.tsx   # 主页输入组件 (Main input component with TipTap editor)
│   ├── ReplyDialog.tsx    # 回复对话框组件 (Reply dialog component)
│   ├── RetweetDialog.tsx  # 转发对话框组件 (Retweet/quote dialog component)
│   ├── ShareDialog.tsx    # 分享对话框组件 (Share dialog component)
│   ├── CompactReplyInput.tsx # 紧凑回复输入组件 (Compact reply input component)
│   ├── CommentsList.tsx   # 评论列表组件 (Comments list component)
│   ├── MessageCard.tsx    # 主消息卡片组件 (Main message card component)
│   ├── QuotedMessageCard.tsx # 引用消息卡片组件 (Quoted message card component)
│   ├── ActionRow.tsx      # 操作按钮行组件 (Action buttons row component)
│   ├── TipTapViewer.tsx   # 富文本查看器组件 (Rich text viewer component)
│   ├── MediaGrid.tsx      # 媒体网格显示组件 (Media grid display component)
│   ├── ImageLightbox.tsx  # 图片灯箱组件 (Image lightbox component)
│   ├── GoldieAvatar.tsx   # AI/用户头像组件 (AI/User avatar component)
│   ├── layout/            # 布局组件 (Layout components)
│   │   ├── MainLayout.tsx # 主布局组件
│   │   ├── LeftSidebar.tsx # 左侧边栏 (Desktop left sidebar)
│   │   ├── RightSidebar.tsx # 右侧边栏 (Desktop right sidebar with search)
│   │   └── MobileNav.tsx   # 移动端导航 (Mobile navigation)
│   ├── MessagesList.tsx   # 消息列表组件 (Message display with real-time updates)
├── lib/
│   ├── socket/           # Socket.IO server configuration
│   ├── queue/            # Simple in-process queue setup
│   ├── ai/               # RAGFlow and AI service integrations
├── store/                # Zustand state management
├── hooks/                # Custom React hooks
│   ├── useShare.ts       # 分享功能 Hook (Share functionality hook)
│   └── use-mobile.tsx    # 移动端检测 Hook (Mobile detection hook)
└── types/                # TypeScript type definitions
prisma/
├── schema.prisma         # Database schema
└── seed-ai-commands.ts   # Seed script for AI commands
scripts/
├── worker.ts             # Background worker process
HttpAPIRAGFlow/           # RAGFlow API automation scripts and documentation
```

## Database Schema Patterns

- **Multi-tenant design**: Most models have `workspaceId` or `userId` relations
- **Cascade deletion**: User/account/session deletions cascade properly
- **Message versioning**: Edit history preserved for auditing
- **AI Command registry**: `AICommand` model stores predefined prompts
- **Social relationships**: `Retweet` model tracks quote/retweet relationships
- **Media metadata**: `Media` model tracks file uploads separately from messages

## Important Constraints

- Build step required before running dev server (`pnpm build && pnpm dev`)
- Database must be seeded for AI commands to work
- RAGFlow integration requires external service configuration per workspace
- Background worker is automatically started via instrumentation.ts when the app boots

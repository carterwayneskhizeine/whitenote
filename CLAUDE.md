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

### Port Convention

This project is fixed to port **3077**. The port is defined in three places, and all three must stay in sync:

| Location | Content | Purpose |
|------|------|------|
| `package.json` → `scripts.dev` | `next dev --webpack -p 3077` | Default port for `pnpm dev` |
| `.env` → `PORT` | `PORT=3077` | Port read by `pnpm start` (server.ts) |
| `server.ts` | `process.env.PORT \|\| "3077"` | Fallback when `.env` is missing |

`example.env` is a template copy of `.env`; keep their ports identical. When changing the port, change all three places together.

### Running Persistently in tmux (VPS Deployment)

The live service runs in **production mode** via `pnpm start`
(`cross-env NODE_ENV=production tsx server.ts`). Do not keep `pnpm dev` as the
persistent service — dev mode compiles on demand and feels noticeably laggy.

```bash
# Start (session name is fixed to "whitenote"; logs go to logs/prod.log; requires a prior pnpm build)
tmux new-session -d -s whitenote -c /root/Code/whitenote
tmux send-keys -t whitenote 'pnpm start 2>&1 | tee logs/prod.log' Enter

# View live output
tmux capture-pane -t whitenote -p

# Restart after code changes: production mode serves the prebuilt bundle,
# so always build before restarting
pnpm build
tmux send-keys -t whitenote C-c
tmux send-keys -t whitenote 'pnpm start 2>&1 | tee logs/prod.log' Enter

# Health check (ready when status=healthy and checks.database=true)
curl -s http://localhost:3077/api/health

# Stop
tmux kill-session -t whitenote
```

`.env` is a local file ignored by `.gitignore`; it contains credentials
(`NEXTAUTH_SECRET` / `ENCRYPTION_KEY`) and must never be committed.

Security-relevant env switches:

- `SSRF_ALLOWED_HOSTS` — outbound AI/media endpoints are SSRF-guarded
  (`src/lib/url-guard.ts` blocks private/loopback targets). A local RAGFlow is
  allowlisted via `SSRF_ALLOWED_HOSTS=localhost:4154`; add any new self-hosted
  AI service there or its integration will be blocked.
- `ALLOW_REGISTRATION=false` — closes open registration (unset = open).
- `STUDIO_PROXY_INSECURE=1` — disables the JWT check in the studio proxy
  (local debugging only; never in production).

### Prisma Studio Proxy (tmux session "studio-proxy")

A separate tmux session runs `node scripts/studio-proxy.mjs`
(172.17.0.1:51212 → 127.0.0.1:51212) so the Cloudflare tunnel can reach
Prisma Studio. It only forwards requests carrying a valid Cloudflare Access
JWT (ES256 verified against the CF account JWKS); direct access from any
Docker container is rejected with 403. Restart it like the main service:
`tmux send-keys -t studio-proxy C-c`, then re-run the same command in that
session. Studio itself runs in the "prisma" tmux session.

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
│   ├── page.tsx           # Home page
│   ├── status/[id]/       # Message detail pages
│   │   ├── page.tsx       # Message detail page
│   │   ├── reply/page.tsx # Mobile reply page
│   │   └── comment/[commentId]/
│   │       ├── page.tsx   # Comment detail page
│   │       └── reply/page.tsx # Mobile comment reply page
│   ├── retweet/page.tsx   # Mobile retweet page
│   ├── share/[id]/        # Public share page
│   └── [workspace]/       # Workspace-scoped pages
├── components/            # React components
│   ├── InputMachine.tsx   # Main input component (TipTap editor)
│   ├── ReplyDialog.tsx    # Reply dialog component
│   ├── RetweetDialog.tsx  # Retweet/quote dialog component
│   ├── ShareDialog.tsx    # Share dialog component
│   ├── CompactReplyInput.tsx # Compact reply input component
│   ├── CommentsList.tsx   # Comments list component
│   ├── MessageCard.tsx    # Main message card component
│   ├── QuotedMessageCard.tsx # Quoted message card component
│   ├── ActionRow.tsx      # Action buttons row component
│   ├── TipTapViewer.tsx   # Rich text viewer component
│   ├── MediaGrid.tsx      # Media grid display component
│   ├── ImageLightbox.tsx  # Image lightbox component
│   ├── GoldieAvatar.tsx   # AI/User avatar component
│   ├── layout/            # Layout components
│   │   ├── MainLayout.tsx # Main layout component
│   │   ├── LeftSidebar.tsx # Desktop left sidebar
│   │   ├── RightSidebar.tsx # Desktop right sidebar with search
│   │   └── MobileNav.tsx   # Mobile navigation
│   ├── MessagesList.tsx   # Message display with real-time updates
├── lib/
│   ├── socket/           # Socket.IO server configuration
│   ├── queue/            # Simple in-process queue setup
│   ├── ai/               # RAGFlow and AI service integrations
├── store/                # Zustand state management
├── hooks/                # Custom React hooks
│   ├── useShare.ts       # Share functionality hook
│   └── use-mobile.tsx    # Mobile detection hook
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

## Subagent Policy

- Launch at most **4 subagents in parallel** per batch. The user's coding plan enforces rate limits on parallel agent usage, and batches larger than 4 exhaust the quota.
- If a task needs more subagents, split it into sequential waves of 4 or fewer, waiting for each wave to complete before launching the next.

# 14 · Handoff — current state

> Read this first if you are picking the project up cold.

## What is built

| Milestone | Status | Notes |
|---|---|---|
| M0 Foundations | ✅ | Next.js 16, Tailwind 4, TypeORM/Postgres, migrations, env, proxy auth |
| M1 Dreams + emotional anchor | ✅ | Grid, sheet, create/edit/delete, gallery, milestones, savings |
| M2 Accountability loop | ✅ | Telegram handler, Whisper, AI routing, check-in state machine, hourly cron |
| M3 Tracking & gamification | ✅ | Kanban, heatmap, points/levels, streaks, decay alerts |
| M4 Money + reflection | ✅ | Savings target/entries/history, North Star rollup, reflection API |
| M5 Dashboard | ✅ | North Star, score dial, priorities, recap, heatmap, why-you-started |
| M6 Reports | ✅ | Weekly/monthly/custom, trajectory, AI narrative, PDF, Resend email |
| M7 MCP server | ✅ | `/api/mcp`, 29 tools, bearer auth |
| M8 PWA | ✅ | Manifest, icons, offline shell, service worker |
| M9 Polish | ◐ | a11y basics, reduced motion, empty states; onboarding copy pending |

## Stack (final)

- **Next.js 16** (App Router, TS strict), **Tailwind 4**, hand-built shadcn-style primitives.
- **Postgres** via **TypeORM** (Supabase in production). No SQLite fallback.
- **Auth:** single-user **6-digit PIN** (scrypt hash, signed httpOnly cookie). No default; set on first launch.
- **AI:** Groq (`openai/gpt-oss-120b`) → OpenRouter free models → optional Grok/DeepSeek. Deterministic heuristic fallback when no key.
- **Voice:** Groq Whisper (`whisper-large-v3`).
- **Images:** Cloudinary (Supabase Storage fallback).
- **Email:** Resend.
- **Scheduler:** Supabase `pg_cron` 3×/day (00:00, 08:00, 16:00 PKT) → `/api/cron/check-ins`.
- **MCP:** Streamable HTTP at `/api/mcp`.

## Run it

```bash
pnpm install
pnpm db:migrate       # creates/migrates Supabase schema
pnpm db:seed          # 8 starter dreams (idempotent)
pnpm dev              # http://localhost:3000
```

Login: set your own 6-digit PIN on first launch. No default exists.

## Environment

See `.env.example` and `docs/13-env-keys.md`. Required: `DATABASE_URL`, `AUTH_SECRET`.
Recommended: `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `TELEGRAM_BOT_TOKEN`,
`CLOUDINARY_*`, `RESEND_API_KEY`, `OWNER_EMAIL`.

## Verified end-to-end

- PIN login + session cookie + route protection.
- Dashboard renders live Supabase data.
- Dream create/detail/gallery upload to Cloudinary.
- `logDay`: AI parsed activities, priced waste, scored the day.
- Reports: generated weekly report + PDF download.
- MCP: initialize + tools/list returned 29 tools.
- Cron: `POST /api/cron/check-ins` returns state.

## Known gaps

- **Telegram cannot be reached from this dev machine** (network blocks `api.telegram.org`). Deployed on Vercel it will work; use Settings → Register webhook.
- Web push notifications are not implemented (Telegram + PWA offline only).
- Report trajectory is a conservative estimate (1 on-track action ≈ 1% velocity); document says "estimate".
- The Telegram agent uses a lazily-created `telegram_threads` table (16-message memory) instead of a TypeORM migration.
- No automated tests yet.
- `OWNER_EMAIL` must be set for emailed reports.

## Next actions

1. Deploy to Vercel, set env, run migrations against Supabase.
2. Register Telegram webhook from Settings, send `/start` to the bot.
3. Set North Star + identity in Settings, replace seed emotional anchors with real ones.
4. Install the PWA on the phone.

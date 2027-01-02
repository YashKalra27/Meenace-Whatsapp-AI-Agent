# MEENACE.md: agent handbook

Read this before changing Meenace. It explains what Meenace is, how it is wired, what it may and may not do, and how to extend it without breaking the live deployment.

## 1. What Meenace is

Meenace is **Yash's personal AI assistant on WhatsApp** and the phone-side control room of **Kalvion**. Yash sends a WhatsApp message (text, voice note, photo or PDF) to Meenace's business number; Meenace answers with **Gemini**: general chat and questions like any assistant, current information from free web sources, and live Kalvion data and actions through tools. It **remembers each person's preferences, likes and dislikes** across conversations, sets **reminders**, pushes **IPO desk alerts** (single GMP moves are off by default; a **daily IPO digest** goes out at 00:00 IST instead), and relays the **Alpha/Beta paper bots'** updates.

- **The owner and the people they add.** The owner is `OWNER_PHONE`; members (family the owner trusts) are in `DATA_DIR/users.json`, never in the repo, added or removed only by the owner with `CONFIRM`. Members get the **same Kalvion access** but their **own** memory, reminders, chat history, alert settings and confirmation codes; nothing crosses between people. Messages can be passed with `message_user`: the owner to anyone, a member to the owner only. Only the owner manages members. Any other number is logged as `ignored` and gets **no reply at all**.
- **Kalvion** (separate repo: `github.com/YashKalra27/Kalvion`, locally `~/Desktop/Kalvion`) is Yash's self-hosted trading desk for Indian index options: a NIFTY options database and backtest engine, an Upstox account dashboard, the Alpha and Beta paper bots on the Oracle server (`bots/`, controlled through kalvion-agent, the former EC2 control), and an IPO desk. Its own docs: `README.md` and `docs/ARCHITECTURE.md` in that repo.
- **Meenace's role in the ecosystem:** the phone-side window into Kalvion: market data, Upstox account, combined portfolio, Alpha/Beta (live paper trades, backtest record), banks, credit cards (SBI, Scapia, slice: dues, due dates, transactions), the IPO desk (with data freshness on every answer) and system health. Actions: IPO sync now, allotment checks and Upstox re-login run directly; **IPO bids, stock orders (Upstox and Groww accounts), order cancels and adding members need `CONFIRM <code>`**, typed or spoken (section 7). Option orders stay unavailable.
- **Alpha/Beta updates** come from Kalvion's paper bots (`bots/alpha_bot.py`, `bots/beta_bot.py`): they post every entry, adjustment and exit, and hourly snapshots, to `POST /internal/notify` (local only, `NOTIFY_TOKEN`), and Meenace sends them to everyone with the `strategy` alert on. Kalvion's daily run (10:00 IST) posts the owner-only `ledger` topic (monthly ledger update) and `cards` topic (a new card statement at once, then each unpaid bill every morning until it's marked paid); and the Financer bot (`bots/financer_bot.py`, the paper margin pool under Alpha, Beta and Delta) posts the owner-only `funds` topic: add funds now, early warnings, the 15:35 summary. Members never get any of the three. **GMP from WhatsApp groups** (27 Dec 2026; IPO sites stopped showing it): an iPhone Shortcut on iOS 27's notification trigger posts each group message to Kalvion with its own key (`/gmpkey`, owner only; masked in the logs). Kalvion keeps it and asks `POST /internal/gmp-read` (local, `NOTIFY_TOKEN`), where `src/agent/gmpReader.ts` has Gemini fill in a fixed form (IPO, figure, exact quote; no tools). Kalvion checks the form against the message before saving, and holds doubtful figures for the owner. Photos and cut-off lists: forward them here (`gmp_message`). These are held when the 24-hour window is closed, and a `key` makes a newer held message replace the older one with the same key, so reminders don't pile up. The bots' hourly snapshots carry a key (`alpha-update`, `beta-update`), so the latest one waits instead of being dropped.

History: this repo started as a generic "Claude WhatsApp agent" demo (fictional business, bookings, WhatsApp Flows, human takeover, a React dashboard). All of that was removed on 2026-11-11. If you find old references, they are stale.

## 2. Architecture

```
Yash's WhatsApp ──► Meta WhatsApp Cloud API ──► Tailscale Funnel https://kalvion.<tailnet>.ts.net/webhook ──► Meenace (Docker, Oracle server)
                                                     │
                                       owner check (OWNER_PHONE) ── not owner → ignore
                                                     │
                                      /new, /help  ──┤
                                                     ▼
                     CONFIRM/CANCEL, /memory, /reminders ──┤ (outside the model)
                                     Gemini (tool loop ≤ 6 rounds; model fallback chain)
                                                     │
                                      tools/ ── kalvion_* ──► Kalvion http://127.0.0.1:8001/api/* (same server)
                                                     │  memory_*, reminder_*, news/wikipedia/read_web_page
                                      scheduler ── reminders (30 s), IPO events → alerts (3 min)
                       Kalvion paper bots ── POST /internal/notify ──► people with the strategy alert
                                                     ▼
                                   reply ──► Meta Graph API /messages ──► Yash
```

- **Runtime:** Node 22, TypeScript run directly with `tsx`, Express 4, ES modules (`"type": "module"`, imports end in `.js`).
- **Model:** `@google/genai` SDK. `GEMINI_MODEL` (default `gemini-3.5-flash-lite`) first, then `GEMINI_FALLBACK_MODELS` (default `gemini-3.1-flash-lite,gemini-3.6-flash`) when a model is over quota, overloaded or slower than its time limit (`GEMINI_LITE_TIMEOUT_MS` 12 s for lite models, `GEMINI_TIMEOUT_MS` 40 s for the others). One attempt per model (the SDK's own retries are off). **Lite first, for speed** (measured 30 Nov 2026 with the real prompt and 47 tools): flash-lite answers in ~1 s and picks the same tools, while the free tier of 3.5/3.6-flash allows only 20 requests a day per model (a message takes 2-3) and took 23-140 s a call. While the next model is also a lite one, the two are **hedged**: if the first hasn't answered within `GEMINI_HEDGE_MS` (4 s) or fails, the second starts and the first answer wins (Google's free-tier latency swings by the hour: 0.8 s vs 9 s for the same model). Voice notes are transcribed by the lite models first. On arrival each message is marked read with WhatsApp's typing indicator.
- **Hosting (since 2026-11-28):** Docker container `meenace` on Kalvion's Oracle Always Free server, next to Kalvion, host networking, built from a copy of this repo at `~/meenace` (Kalvion repo: `deploy/oracle/meenace-compose.yml`). Meta reaches `/webhook` only, through Tailscale Funnel; the admin API is not public. Render is retired.
- **State:** JSON files under `DATA_DIR` (`~/meenace/data` on the server, backed up nightly): `memory.json` (memories, alert settings, held messages), `reminders.json`, `conversations.json`, `windows.json`, `webhook_logs.json`, `usage.json` (messages sent this month), `outbox.json` (sends being retried), `keepalive.json` (windows already asked about).

## 3. File map

| Path | Role |
|---|---|
| `src/server.ts` | Webhook (Meta verification + inbound), user gate, commands (`/new`, `/help`, `/memory`, `/reminders`, `CONFIRM`, `CANCEL`), voice transcription first, `/internal/notify` for the bots, admin API |
| `src/agent/prompt.ts` | **Meenace's persona and rules** (the system prompt). Edit this to change behaviour |
| `src/agent/gemini.ts` | Gemini tool-calling loop, quota/error replies |
| `src/tools/types.ts` | `AgentTool` interface: `declaration` (what Gemini sees) + `run(args)` |
| `src/tools/index.ts` | Tool registry (`agentTools`) and `executeTool` |
| `src/tools/core.ts` | `get_current_time_ist` and the IST/NSE-session helper `istNow()` |
| `src/tools/kalvion.ts` | Kalvion HTTP client (`kalvionGet` truncating, `kalvionRequest` full/POST) and market/account/bot tools |
| `src/tools/desk.ts` | IPO desk (overview with freshness, detail, listed, bids, allotments, events, sync, allotment check, bid prepare), portfolio, strategies, banks, credit cards (`kalvion_credit_cards`, with each unpaid bill; `card_mark_paid`, owner only, stops that bill's daily reminder, undoable), system status, Upstox re-login |
| `src/tools/memory.ts` / `src/memory/store.ts` | Long-term memory per person, alert settings, messages held while the 24 h window was closed |
| `src/users/registry.ts` / `src/tools/users.ts` | Owner + members; owner-only `users_list`, `user_add_prepare`, `user_remove_prepare`; `message_user` (owner → anyone, member → owner) |
| `src/tools/ledger.ts` | The owner's Ledger (owner only): `ledger_sheets`, `ledger_read`, `ledger_search`, `ledger_query` (exact counts/totals by Kalvion), `ledger_print` (sends a whole sheet itself, past the model's reply length), `ledger_edit`, `ledger_rows`, `ledger_undo`, `ledger_set_balances`. The monthly ledger update tools (`ledger_month`, `ledger_answer`, `ledger_approve`) are in `desk.ts` |
| `src/tools/brokers.ts` | `stock_order_accounts`, `stock_order_prepare`, `stock_order_cancel_prepare` (Kalvion `/api/brokers/orders*`) |
| `src/delivery.ts` | Sends inside WhatsApp's 24 h window; a failed send goes to an outbox retried every minute; window closed → held (keyed messages: latest only) or dropped |
| `src/keepalive.ts` | One-tap "Keep updates on" button before a window closes (free); a tap or a bare "keep" renews the window and gets no reply |
| `src/whatsapp/usage.ts` | Monthly message count against Meta's free tier: routine stops at `WA_SOFT_CAP`, everything at `WA_HARD_CAP`, all of it if Meta reports a billable message |
| `src/tools/reminders.ts` / `src/reminders/store.ts` | Reminders per person (one-off, daily, weekdays, weekly; IST), said back as today/tomorrow, with a record of what was sent |
| `src/tools/web.ts` | Google News RSS, Wikipedia, `read_web_page` (refuses private/loopback/Tailscale addresses at the moment of connecting; once Meenace has read anything in a request, it opens only links that are in the conversation) |
| `src/actions/pending.ts` | `CONFIRM <code>` flow (per person, 5 minutes) for bids, orders, cancels and members |
| `src/scheduler.ts` | Sends due reminders (to whoever set them) and new IPO events (per person's alert settings) |
| `src/ipoDigest.ts` | The 00:00 IST IPO digest (alert `ipo_digest`), in short blocks by stage: TODAY, OPEN NOW, OPENING SOON, LISTING SOON. Each IPO: GMP and its move in 24 h, profit per lot, retail odds, Mini and BHNI rates heard in the last 2 days, then one line naming the WhatsApp group and time of each figure. One emoji per section, no more. Per person's IPO segment (`all`/`mainboard`/`sme`); Kalvion `GET /api/ipo/digest?at=` |
| `src/whatsapp/media.ts` | Downloads photos, voice notes and documents for Gemini; voice notes are transcribed first so commands can be spoken |
| `src/conversation/store.ts` | Per-phone chat history (last 50 kept) |
| `src/conversation/context.ts` | What the model sees of the past: the last 3 hours as a chat; older messages as dated notes **without their figures** (old numbers used to be repeated as current); and the updates Meenace pushed by itself in the last 12 hours |
| `src/tools/updates.ts` | `my_updates`: what was sent, failed, is being held, and when WhatsApp's window was closed. Answers "where are my updates?" from the log |
| `src/tools/sauda.ts` | The Sauda ledger (owner only; Kalvion › IPOs › Sauda ledger, **not** the Ledger spreadsheet): `sauda_list`, `sauda_save` (add, change, settle; the same deal twice is not added twice), `sauda_delete` |
| `src/whatsapp/client.ts` | Meta Graph API: `sendText` (auto-splits at 4096 chars), `sendButtons`, `sendTemplate` (off: paid), `markAsRead`; 20 s timeout, retries temporary failures (network, 5xx, 429, Meta temporary codes) twice, checks the free-tier cap first |
| `src/whatsapp/windowManager.ts` | Tracks Meta's 24-hour customer-service window per number |
| `src/logger/webhookLogger.ts` | Request log (inbound, outbound, tools used, errors), last 500 |
| `test/runAllTests.ts` | 213 checks, including a fake Kalvion HTTP server |

## 4. Configuration (`~/meenace/.env` on the server)

| Variable | Required | Meaning |
|---|---|---|
| `OWNER_PHONE` | **yes** | Owner's WhatsApp number, digits with country code (`91…`). Unset = Meenace ignores everyone |
| `OWNER_NAME` | no | Name used in the persona. Default `Yash` |
| `GEMINI_API_KEY` | yes | Google AI Studio key |
| `GEMINI_MODEL` | no | Default `gemini-3.5-flash-lite` |
| `GEMINI_FALLBACK_MODELS` | no | Comma-separated, default `gemini-3.1-flash-lite,gemini-3.6-flash` |
| `GEMINI_THINKING` | no | Reasoning before each answer: `minimal`, `low` (default), `medium`, `high`. With none, the lite models agreed with a leading Ledger question against the data; `low` got it right 3/3 at 10-13 s, `medium` 3/3 at 18-25 s (4 Dec 2026) |
| `GEMINI_TIMEOUT_MS` | no | Per-model attempt limit, default 35000 |
| `WHATSAPP_TOKEN` | yes | Permanent System User token (Meta Business Settings → System Users) |
| `WHATSAPP_PHONE_NUMBER_ID` | yes | ID of Meenace's registered number (find it with `whatsapp_biz_phone_numbers`) |
| `WHATSAPP_VERIFY_TOKEN` | yes | Secret phrase Meta echoes when verifying the webhook. Must match the app's webhook config |
| `WHATSAPP_APP_SECRET` | yes | Checks Meta's signature (`X-Hub-Signature-256`) on every message. **Missing or wrong, every inbound message is refused** (`ALLOW_UNSIGNED_WEBHOOK=true` skips the check on a private machine, never in production) |
| `SIMULATION_MODE` | no | `true` = log outbound messages instead of sending. Live is `false` |
| `ADMIN_TOKEN` | no | Bearer for `/api/*`. Unset = admin API disabled |
| `KALVION_URL` | for Kalvion | Kalvion's base URL. On the Oracle server it is set by the compose file to `http://127.0.0.1:8001` |
| `KALVION_API_TOKEN` | for Kalvion | Must equal `KALVION_API_TOKEN` in Kalvion's `.env` |
| `DATA_DIR` | no | Where JSON state lives. Default `./data` |
| `NOTIFY_TOKEN` | for the bots | Shared with Kalvion's `MEENACE_NOTIFY_TOKEN`; guards `POST /internal/notify` |
| `WA_SOFT_CAP` / `WA_HARD_CAP` | no | Messages a month (IST) before routine messages / all messages stop. Default 850 / 950, under Meta's 1,000 free |
| `ALLOW_PAID_TEMPLATES` | no | Leave unset. `true` would let `sendTemplate` send paid template messages |

Never commit real values. `.env` is git-ignored; `.env.example` lists every variable.

## 5. Kalvion integration contract

**Auth.** Kalvion's FastAPI middleware (`backend/kalvion/main.py`, `auth_gate`) accepts `Authorization: Bearer <KALVION_API_TOKEN>` and treats it as **the owner**. Owner-only prefixes: `/api/account/`, `/api/upstox/`, `/api/remote/`, `/api/ipo/`. Meenace therefore sees exactly what Yash sees in Kalvion's UI.

**Reachability: solved (2026-11-28).** Meenace runs on the same Oracle server as Kalvion and calls it at `http://127.0.0.1:8001`. Kalvion's IPO data comes from a real Chrome on that server (signed in to IPO Premium by Yash over VNC, with Kalvion's extension), so it stays fresh while the Mac is off.

Kalvion's own rule applies: *bind to 127.0.0.1 unless `KALVION_API_TOKEN` is set; this process holds the Upstox token and can control the trading bots.*

**Endpoints Meenace uses today** (all `GET`, all under Kalvion's `/api`):

| Tool | Endpoint |
|---|---|
| `kalvion_market_status` | `/api/market/status` |
| `kalvion_market_indices` | `/api/market/indices` |
| `kalvion_search_instruments` | `/api/instruments/search?q=&limit=` |
| `kalvion_quotes` | `/api/market/quotes?keys=` (comma-separated Upstox instrument keys) |
| `kalvion_watchlist` | `/api/watchlist` |
| `kalvion_account_summary` | `/api/account/summary` (Upstox serves funds 05:30-24:00 IST only) |
| `kalvion_holdings` / `_positions` / `_orders` | `/api/account/holdings`, `/positions`, `/orders` |
| `kalvion_bot_hosts` | `/api/remote/hosts` |
| `kalvion_bots` | `/api/remote/{host}/bots` (proxied to kalvion-agent `GET /v1/bots`) |
| `kalvion_backtest_jobs` | `/api/jobs?limit=` |
| `kalvion_ipo_list` / `_applications` / `_allotments` | `/api/ipo/list`, `/applications`, `/allotments` |
| `ipo_daily_digest`, the 00:00 digest | `/api/ipo/digest?at=<epoch>` |
| `kalvion_credit_cards` | `/api/banks/cards`, `/api/banks/cards/transactions` |
| `kalvion_strategies_live` | `/api/portfolio/paper` (Alpha, Beta, Delta cycles), `/api/portfolio/paper/trades` (Gamma, Chase-X, Result-Hunter trade by trade, with what was checked on quiet days), `/api/portfolio/paper/books` (week and month totals) |
| `sauda_*` (owner) | `/api/ipo/sauda`: `GET`, `POST`, `PUT /{id}` (whole deal), `DELETE /{id}` |
| `kalvion_ipo_apply_prepare` | `GET` and `POST /api/ipo/apply`: accounts that already bid are left out; after CONFIRM the jobs are watched for up to 5 minutes and each account's result is sent |
| `financer` (owner) | `/api/financer`: margin blocked, cover, money to add, holdings, next session |
| `financer_funds` (owner) | `POST /api/financer/funds`: records money put in (or, negative, taken out) |
| `gmp_message`, `gmp_feed`, `gmp_review` (owner) | `/api/ipo/gmp/message`, `/api/ipo/gmp/feed`, `/api/ipo/gmp/reads/{id}` |
| `card_mark_paid` (owner) | `POST /api/banks/cards/{card}/paid` or `/api/banks/cards/statements/{id}/paid`; undo `DELETE` |
| `ledger_*` (owner only) | `/api/banks/ledger/sheets`, `read`, `search`, `query`, `cells`, `rows`, `undo`, `month`, `month/answers`, `month/balances`, `month/approve` |

Other Kalvion endpoints worth knowing for new tools: `/api/market/candles?key&interval&days`, `/api/options/expiries`, `/api/options/contracts?expiry=`, `/api/builder/chain`, `/api/market/live-chain`, `POST /api/backtests`, `POST /api/sweeps`, `/api/jobs/{id}`. The EC2 agent (via `/api/remote/{host}/…` → `/v1/…`): `bots/{name}`, `bots/{name}/logs`, `bots/{name}/config`, `bots/{name}/tradebook`, `audit`, and the **mutating** `bots/{name}/{start|stop|restart}`, `kill-switch`, `bots/{name}/config` (PUT), `bots/{name}/code` (PUT), `bots/{name}/rollback`, `token/refresh`, `git/pull`.

If you change a Kalvion route, update the matching tool here and this table.

## 6. Rules Meenace must keep

These are product decisions, not style. Keep them unless Yash explicitly changes them.

1. **Known people only.** Never reply to, or reveal anything to, a number that isn't the owner or a member, and never pass one person's memories, reminders or chats to another.
2. **Real data only.** Every figure in a reply comes from a tool result in that turn. No estimates, no recalled prices. (Kalvion itself has the same rule: real Upstox data only.)
3. **Money and access need CONFIRM.** IPO bids, stock orders, order cancels and adding/removing members run only on `CONFIRM <code>` from the same person (5 minutes, once, matched outside the model; a transcribed voice note counts). Kalvion also refuses stock orders unless `KALVION_ORDERS=1`, and brokers accept API orders only from the server's registered static IP (SEBI, 1 Apr 2026). Never option orders, configs or code.
7. **Memory without secrets.** `memory_save` refuses passwords, OTPs, PINs, PAN, Aadhaar, card and account numbers.
4. **WhatsApp style.** Short, `*bold*` for key figures, bullets, no tables or headings, ₹ with Indian digit grouping, IST times.
5. **Honest about being an AI** (Gemini) when asked.
6. **Fail politely.** Quota exhausted (HTTP 429) → the fixed quota message; other Gemini errors → "trouble thinking, resend"; no Gemini key → "not connected". Never fall back to invented answers.
8. **The Ledger is the owner's alone.** Full read and edit access for the owner, PAN Directory included; members never see the tools or the prompt section. Every edit is a new Ledger revision with the one before kept (`ledger_undo`). The ledger text, PANs included, goes to Gemini when he asks about it (see section 9).

## 7. Extending Meenace

### Add a read-only tool
1. Write an `AgentTool` in `src/tools/kalvion.ts` (or a new `src/tools/<area>.ts`): a `declaration` with a snake_case `name`, a description that says *when* to use it, and a JSON Schema in `parametersJsonSchema`; and a `run(args)` returning plain JSON. Return `{ error }` rather than throwing.
2. Register it in `src/tools/index.ts`.
3. Add a check in `test/runAllTests.ts` (the fake Kalvion server records the URL and auth header).
4. Mention it in the prompt only if the model needs a rule about it; the declaration usually suffices.

### Add a write action (bots, orders, configs): required pattern
Real money is involved (Kalvion: `DRY_RUN = False` needs `allow_live_trading` on the server *and* a typed confirmation). A WhatsApp message can be mistyped, and an LLM can misread intent. So:
1. The tool **never executes directly**. It creates a pending action (what, target, parameters) with a short random code and a 2-minute expiry, and Meenace replies with an exact summary: *"Stop proto3 on ec2-mumbai? Reply `CONFIRM 4821` within 2 minutes."*
2. `server.ts` handles `CONFIRM <code>` **outside the model**: it matches the code, checks the expiry and the owner, executes once, and reports the real result.
3. Never let live-trading switches (`DRY_RUN`, `allow_live_trading`), code upload or `kill-switch` go through without that step. Log every executed action.

### Proactive messages (alerts, daily summaries)
Meta allows free-form messages only within **24 hours of the person's last message** (`windowManager.isFreeformAllowed`). Inside it, `deliver()` sends; outside it messages are **held** (`memoryStore.addMissed`) and delivered as "While you were away" before the next reply.

**Yash's rule (12 Dec 2026): Meenace must never cost money.** Meta pricing since 1 Oct 2026: 1,000 free service messages a month per business number, then charged (or not delivered, as no payment method is on file); every template outside the window is charged. So:
- **No templates.** `sendTemplate` refuses unless `ALLOW_PAID_TEMPLATES=true`.
- **Keep-alive instead** (`src/keepalive.ts`): before a window closes (3 h left, or from 21:00 when it would close overnight; 08:00-22:00 IST only; once per window; people with the `strategy` alert) Meenace sends a **"Keep updates on" button**. A tap renews the window, gets no reply. A bare `keep` (e.g. a phone automation every morning) does the same.
- **Budget** (`src/whatsapp/usage.ts`): every sent message is counted per IST month (`GET /api/status` → `whatsappUsage`). Routine (snapshots, IPO alerts, digest) stops at 850, everything at 950, and all sending stops for the month if a status webhook ever says `billable: true`. Typical use is ~400 a month (Dec 2026).
- **Never lose an update:** temporary failures are retried (client), then the outbox retries every minute (20 min for routine, 6 h for the rest), then it is held. The 12:30 Alpha update of 11 Dec 2026 was lost to one `fetch failed` before this.
- **Never send twice** (14 Dec 2026: Meta failed every send 10:30-11:44 IST with `#131000`; each `/internal/notify` then outlasted the bots' 15 s timeout, the bots re-posted every minute, and 16 copies of one Beta message went out on recovery). `/internal/notify` answers within 5 s and keeps sending in the background, in order; the same topic + text within 30 min is a re-post and is ignored; a message is queued once per person (a newer keyed snapshot replaces the older one, even mid-retry); outbox runs never overlap and space sends 1.5 s apart (Meta's per-person burst limit, `#131056`, is retried).; a keyed snapshot that gets through clears an older held one with the same key.

### Change the persona
Edit `src/agent/prompt.ts`. Keep the rules of section 6.

## 8. Meta / WhatsApp setup (already done)

- Business **"Yash Kalra"** (verified). App **"Meenace"** (development mode, not published). WhatsApp account "Meenace" with one registered number, subscribed to the app. Look up IDs with the WhatsApp Business Tools MCP rather than hard-coding them.
- Webhook: `https://kalvion.<tailnet>.ts.net/webhook` (Tailscale Funnel to the Oracle server, set 2026-11-28 through the app's `/subscriptions` API), verify token = `WHATSAPP_VERIFY_TOKEN`, app secret set so signatures are checked.
- **Not done (Yash's choice, 2026-11-11):** publishing the app and adding a payment method. Who gets answers is decided by Meenace's own list (owner + `users.json`); whether Meta delivers a new member's first messages to an unpublished app is not yet confirmed: check `GET /api/logs` when a member first writes (an `ignored` or `message` entry means it arrived). Messages work today without them; if inbound events stop or replies are "sent" but never arrive, these are the first suspects.
- **WhatsApp Business Tools MCP** (`https://mcp.facebook.com/whatsapp_business_tools`, server name `whatsapp_business_tools`, user scope in Claude Code) can list numbers, check onboarding status (`whatsapp_biz_onboarding_status`), manage templates and send messages. Its rules: call `whatsapp_biz_businesses` first and let the user pick; confirm before any write. Claude Code's auto-mode classifier has blocked `whatsapp_biz_configure_webhooks` and `whatsapp_biz_publish_app` before; ask Yash to do those in the dashboard or allow them.

## 9. Gemini limits

- Free tier: small daily caps per Google project (Flash-Lite has the most headroom), and Google **may use free-tier prompts and replies to improve its products**. Kalvion data in prompts includes Yash's holdings and positions; a paid key avoids that.
- **Google Search grounding is not in the free tier** for this key (`RESOURCE_EXHAUSTED`), so current information comes from `news_headlines` (Google News RSS), `wikipedia_lookup` and `read_web_page`.
- Flash models are sometimes overloaded (503) for long stretches; the fallback chain keeps replies coming from Flash-Lite meanwhile.
- Each tool round is one request: a message that uses one tool costs two requests.
- `MAX_TOOL_ROUNDS = 10` in `gemini.ts` is a loop guard, not a rate limit (several Ledger questions in one message need several reads). Replies may be up to 8,192 tokens; whole sheets go out through `ledger_print`, not the model.
- Gemini 3.x returns thought signatures with function calls; the loop sends the model's turn back unchanged so they are preserved. Keep it that way.

## 10. Operating and testing

```bash
npm install
npm test            # 213 checks, temp DATA_DIR, no network except a local fake Kalvion
npm run typecheck
npm start           # needs .env; SIMULATION_MODE=true logs instead of sending
```

Admin API (needs `ADMIN_TOKEN`; reachable only on the server): `curl -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:3000/api/<x>`. Deploy: rsync the repo to `~/meenace`, `docker build -t meenace:local .`, `docker compose -f ~/kalvion/deploy/oracle/meenace-compose.yml up -d --force-recreate`.

| Endpoint | Use |
|---|---|
| `GET /api/status` | Config health: WhatsApp live/simulated, owner set, Gemini key, Kalvion connected, tool list |
| `GET /api/logs?limit=50` | What came in, what went out, tools used, errors. First stop for any "it didn't reply" |
| `GET /api/conversations` | Stored history |
| `GET /api/memory` | Per person: memories, alert settings, reminders and recent sends; executed actions |
| `POST /api/agent {"text": "..."}` | Run the agent and get the reply **without** sending a WhatsApp message (costs Gemini quota) |

WhatsApp commands (anyone allowed): `/new` (forget the conversation; memories stay), `/memory`, `/reminders`, `/help`, `CONFIRM <code>`, `CANCEL`.

**Debugging "no reply":** `GET /api/logs`. No inbound entry → Meta isn't delivering (webhook URL/verify token, account subscription, app unpublished). `ignored` → sender isn't `OWNER_PHONE`. Inbound with an error reply → Gemini (quota/key). Outbound 4xx → Meta token or 24-hour window. `[DELIVERY] send failed` / `outbox` lines → network trouble, retried. `whatsappUsage` near the caps → routine messages paused for the month.

## 11. Conventions

- Commit each tested change and push to `main` straight away, then deploy to the Oracle server (section 10). Author is **YashKalra27** only. **No AI co-author trailers.** Never force-push.
- Match the existing code style: two-space indent, single quotes, sparse comments that explain *why*.
- Keep secrets out of the repo, logs and replies (the logger records message text but no tokens).
- Before committing: `npm run typecheck && npm test`.

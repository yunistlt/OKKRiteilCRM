# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

OKKRiteilCRM — a Next.js 14 (App Router) CRM/quality-control platform for a Russian retail business. It ingests data from **RetailCRM** (orders) and **Telphin** (phone calls), transcribes and analyzes calls, scores order/manager quality against configurable rules, and runs a fleet of specialized AI agents (each with a Russian persona/name) on top of that data. Deployed on **Vercel**; data lives in **Supabase (Postgres)**.

> ## ⚠️ ОТ RETAILCRM ОТВЯЗАЛИСЬ — вся работа в нашей базе
>
> Решение владельца, в силе с 09.10.2026. **ОКК — единственная система учёта.**
> Заказы, статусы, правки, оплаты, заявки всех служб и звонки живут только у нас.
> **RetailCRM — архив на чтение**, и он уже не пополняется: подкачка заказов
> выключена 05.10.2026, звонки (`retailcrm_calls`) не приходят с 09.10.2026.
>
> **Что это значит на практике:**
> - Пустая или отставшая таблица с префиксом `retailcrm_` — это норма, а не
>   поломка. Не «чинить» такие синки и не предлагать брать данные оттуда.
> - Источник звонков — `raw_telphin_calls` + наша привязка `call_order_matches`
>   (представление `call_order_link`). Ветка через `retailcrm_calls` там осталась
>   только ради дней до отвязки.
> - Запись в RetailCRM запрещена и закреплена сторожем
>   `tests/retailcrm-read-only.test.ts`. Единственная дверь правки заказа —
>   `editOrder` (`lib/own-crm/edit-order.ts`).
> - Заметки и документы, написанные до октября 2026, в части «берём из RetailCRM»
>   устарели — сверяйся с этим абзацем.

**Language policy (hard rule):** All user-facing text, AI-generated reasons, rule names, and explanations MUST be in **Russian**. Internal logic, slugs, filtering, and data comparisons use technical codes only. Never hardcode Russian display strings or status lists in logic — fetch mappings dynamically from the DB. See `.agent/workflows/constraints.md`.

## Нагрузка — проверять до выкатки (ЗАКОН)

Любая правка оценивается на нагрузку ДО выкатки: сколько запросов в минуту она
добавит («частота × вкладки × люди», для виджета — «× одновременные посетители
сайта») и какой план у её запросов к базе.

Правила фонового опроса во фронте и виджете:

- интервал не чаще 5 с;
- скрытую вкладку не опрашиваем (`document.hidden`);
- не опрашиваем, пока нечего получать (виджет — только при начатом разговоре).

Почему: 22.10.2026 сервис лежал час. Нагрузка копилась неделю — виджет «Елена»
всегда давал 60–170 тыс. запросов в день, окно входящего звонка (с 07.10)
добавило ещё 100–220 тыс.; вместе ~1350 запросов в секунду при пяти работающих
людях. Прокси перед Vercel упёрся в лимиты и отдавал 504, хотя база простаивала.
После выкатки смотреть коды ответов и топ URL в `access.log` на VPS-прокси.

## Выкатка — раз в день в 18:00 (ЗАКОН)

Решение владельца 08.12.2026. Обновления ОКК выезжают на прод **один раз в
день, в 18:00 по часам ноутбука Андрея**. В течение дня правки копятся.

- Чат работы в прод сам не выкатывает: в `main` днём не вливаем и не пушим.
  Работа = коммит в свою ветку + `git push -u origin <ветка>`. Ответ Андрею —
  «ветка запушена, уедет в выкатку в 18:00».
- Миграции (только аддитивные) можно накатить на базу сразу — код, который их
  ждёт, приедет вечером.
- В 18:00 задача по расписанию `okk-vykatka-18-00` собирает ветки дня в
  `release/ГГГГ-ММ-ДД`, гоняет тесты и сборку, вливает в `main`, пушит
  (Vercel выкатывает с `main`) и проверяет прод. Ветка с конфликтом или
  падающими тестами в релиз не едет — о ней доклад.
- Срочная починка лежащего прода — исключение, только по прямому слову Андрея.

## «Что нового в сборке» — к каждой правке (ЗАКОН)

Решение владельца 14.12.2026. Каждая выкатка фиксирует, что в ней **нового** и
что **исправлено**; после выкатки человек при перезагрузке страницы видит окно
«Что нового в сборке» со ссылками на инструкции.

- Ветка с видимой людям правкой кладёт ОДИН файл
  `release-notes/ГГГГ-ММ-ДД-<ветка>.json`: `kind` new/fix, `text` по-русски для
  менеджера, `help` — slug инструкции из `docs/instructions/`. Формат —
  `release-notes/README.md`, проверка — `tests/release-notes.test.ts`.
- Внутренние правки (кроны, скрипты, тесты) в журнал не пишем.
- Выкатка 18:00 проверяет запись у каждой ветки, ставит дату выкатки, нет
  записи — пишет её сама по коммитам и говорит об этом в отчёте.

## Commands

```bash
npm run dev            # local dev server (next dev)
npm run build          # production build (also the type-check gate — there is no separate tsc script)
npm run lint           # next lint (eslint)
npm run test           # vitest run (tests live in tests/, *.test.ts)
npm run test:watch     # vitest watch
npx vitest run tests/rate-limit.test.ts   # run a single test file
```

Domain-specific quality gates (run before changing the named subsystems):
```bash
npm run okk:consultant-quality-gate    # MANDATORY before changing OKK consultant routing/prompt/catalog/seeding/privacy
npm run okk:consultant-regression      # deterministic benchmark + golden checks
npm run okk:consultant-real-cases:refresh   # rebuild anonymized golden fixture from live DB (POSTGRES_URL/DATABASE_URL)
npm run legal:regression               # legal agents regression
```

Migrations are raw SQL in `migrations/` (123+ files, date-prefixed). There is no migration runner framework — `scripts/migrate.js` / `scripts/apply-migration.js` execute a hardcoded file via `postgres`-js against `DATABASE_URL` from `.env.local`. To apply a new migration, point one of those scripts at it or run the SQL directly. Migrations must be additive/backwards-compatible (new columns with defaults, no breaking changes).

## Architecture

### Request flow & auth
- `middleware.ts` gates every route. Public prefixes (`/login`, `/api/auth`, `/api/cron`, `/api/sync`, `/api/matching`, `/api/monitoring`, `/api/widget`) bypass auth; everything else requires a session.
- Auth is JWT-based via `jose` (`lib/auth.ts`), supporting two sources: Supabase tokens (`sb-access-token`) and a legacy `auth_session` cookie. Roles: `admin | okk | rop | manager | demo`.
- RBAC is a route-prefix → allowed-roles table in `lib/rbac.ts` (`DEFAULT_ROUTE_RULES`). `lib/rbac-server.ts` resolves it server-side (rules can be overridden in DB). When adding a page or API route, add a matching `RouteRule` or it inherits the longest-prefix match — `tests/rbac-coverage.test.ts` enforces this (page↔API role parity + a baseline of legacy uncovered routes; new routes must get their own rule).

### Database access
- **Server code uses the service-role client** exported from `utils/supabase.ts` as `supabase` (a lazy Proxy) — this bypasses RLS. There is no generated typed client in active use; queries are largely untyped. Other clients: `utils/supabase-admin.ts`, `utils/supabase-user.ts`, `utils/supabase-browser.ts` / `lib/supabase-browser.ts` (browser).
- `OPENAI_API_KEY` access goes through `utils/openai.ts` (`getOpenAIClient`, `isOpenAIConfigured`). AI work degrades gracefully when unconfigured rather than crashing.

### Event-driven pipeline (the core of the system)
External events (RetailCRM order changes, Telphin call/recording webhooks) are **not** processed synchronously. They enqueue jobs into a Postgres-backed queue, and **Vercel cron** invokes worker routes that claim and process them. This is the central pattern — understand it before touching sync/analysis.

- **Job queue**: `lib/system-jobs.ts` defines `SystemJobType`, `enqueueSystemJob`, `claimSystemJobs`, `completeSystemJob`, `failSystemJob`, idempotency keys, retry/backoff, concurrency keys, and dead-lettering.
- **Worker routes**: `app/api/cron/system-jobs/<job>/route.ts`. Each is a `GET` handler (`export const dynamic = 'force-dynamic'`, `maxDuration = 300`), checks `CRON_SECRET` via `Authorization: Bearer`, gates on a runtime feature flag (`isSystemJobsPipelineRuntimeEnabled`), claims a small batch with a concurrency cap, and records success/failure via `lib/system-worker-state.ts`.
- **Schedules**: `vercel.json` `crons` — most run every 1–2 minutes (order delta/upsert, call match, transcription, semantic rules, score refresh), plus nightly reconciliation, watchdog (every 5 min), system audit (every 4h).
- **Principles** (`docs/ARCHITECTURE.md`): webhook-first with poller fallback; each domain object has one canonical table (`orders`, `raw_telphin_calls`, `raw_order_events`) — legacy tables are read-only fallbacks; idempotency everywhere; graceful degradation when OpenAI/RetailCRM are down.

### AI agents
Each agent is a specialized module that reads from one table and writes to one table/queue — they hand off via tables, not synchronous calls. The personas (Семён/OKK consultant, Анна/order facts, Максим/rules & penalties, Игорь/SLA, Елена/lead catcher, plus the Legal team Лев/Дарья/Борис/Григорий) are the **source of truth** documented in `docs/ai-team/STAFF_ROLES.md`. Read it before modifying agent logic.

Major subsystems (each is a cluster of `lib/*.ts` + `app/api/*` + `app/<feature>` + `docs/<feature>`):
- **OKK Consultant ("Семён")** — `lib/okk-consultant*.ts`, `lib/okk-evaluator.ts`. Most safety-critical; has a strict quality gate and golden fixtures. Chats are global and isolated from order context.
- **Rules & quality** — `lib/rule-engine*.ts`, `lib/quality-control.ts`, `lib/violations.ts`, `lib/prioritization.ts`, `lib/semantic.ts`.
- **RetailCRM sync** — `lib/retailcrm/`, `lib/sync/`. **API v5 constraint:** `limit` param MUST be exactly `20`, `50`, or `100` — other values give 400. **Единый справочник интеграции (эндпоинты, имена env-ключей/полей/таблиц, коды справочников RetailCRM) — `lib/retailcrm/` (`README.md` / `API.md` / `NAMING.md`); сверяйся с ним, а не ищи заново.**
- **Telphin calls & transcription** — `lib/telphin*.ts`, `lib/call-matching.ts`, `lib/transcribe.ts` / `lib/transcription.ts`.
- **Legal AI** — `lib/legal-*.ts` (consultant, contract analysis, OCR, antivirus, counterparty check).
- **Lead Catcher ("Елена")** — `app/api/lead-catcher/*`, `app/lead-catcher`, embeddable widget (`/api/widget`).
- **Corporate Messenger — removed 10.12.2026.** Internal communication moved to ЦехУспех; the only chat left in ОКК is the consultant Семён. Tables `chats`, `messages`, `chat_participants`, `messenger_push_*` are left in the DB as a read-only archive. User avatars moved to `lib/profile/avatar.ts` + `/api/auth/avatar`.
- **Salary ОП ("Зарплата")** — `lib/salary/`, `app/salary`, `app/api/salary/*`. Composable bonus-block engine (per-manager schemes/roles), effective-dated, zero-hardcode. **Read `docs/salary/OVERVIEW.md` (as-built canonical guide) before changing anything.** UI follows `golds/`.

### Conventions
- TypeScript strict mode is on (`noUnusedLocals`, `noUnusedParameters`). Import alias `@/*` maps to repo root.
- Zod for runtime validation of API inputs.
- `app/actions/` holds Next.js server actions; `app/api/` holds route handlers.
- `scripts/` (excluded from tsconfig) are operational `tsx` scripts — seeding, backfills, regression harnesses, one-off DB ops. `scratch/` is throwaway.
- Structured JSON logging; Telegram alerts (`lib/telegram.ts`) only fire on SLA breach, de-duplicated.

## Docs

`docs/INDEX.md` is the documentation map; `docs/ARCHITECTURE.md` has the full architectural principles; `docs/GLOSSARY.md` defines domain terms. Per-subsystem docs live under `docs/<subsystem>/`.

---

## Как отвечать Андрею

Коротко. Это главное правило.

- Ответ — несколько строк. Длинный разбор только по прямой просьбе.
- Сразу итог, без подводки и пересказа задачи.
- Не писать то, что не спрашивали: косвенное, «на будущее», советы вдогонку.
- Варианты — одной строкой каждый, без расписывания плюсов и минусов.
- Сделал — скажи что и где. Не вышло — скажи почему, одной фразой.
- Тон спокойный, без извинений и похвалы.

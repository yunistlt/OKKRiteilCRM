# Модели OpenAI: где заданы, сколько стоят, как откатить

**Состояние на 28.12.2026: Андрей сказал «выкатывай в прод» — едет в выкатку 18:00.**
Перед вливанием — шаги 1–2 раздела «Выкатка».
OpenAI отключает GPT-4o, 4o mini, 4.1, 4.1 mini **14.01.2027**.

Модели названы в одном файле — [`lib/ai/models.ts`](../../lib/ai/models.ts). Замена — одна строка.
Параметры под модель приводит `lib/ai/model-compat.ts`; через него идут все вызовы чата
(`utils/openai.ts`). Имена старых моделей, оставшиеся в `ai_prompts.model` и в переменных
`LEGAL_ENFORCEMENT_MODEL` / `LEGAL_MATTERS_MODEL`, переводятся на действующие на лету.

## Роли

| Роль | Было | Стало | Цена за 1 млн, вход / кэш / выход |
|---|---|---|---|
| `fast` | gpt-4o-mini (0,15 / 0,075 / 0,60) | gpt-6-luna | 0,10 / 0,01 / 0,50 |
| `accurate` | gpt-4.1 (2 / 0,50 / 8), gpt-4o (2,50 / 1,25 / 10) | gpt-6.1-terra | 1 / 0,05 / 5 |
| `tools` | gpt-4o | gpt-5.5 | 5 / 0,50 / 30 |
| `reasoning` | gpt-5.5 | gpt-5.5, без изменений | 5 / 0,50 / 30 |

Почему так: Luna — официальная замена всей четвёрки. Для точных задач взята Terra — на
ступень сильнее и всё равно вдвое дешевле 4.1. Инструменты в chat.completions Terra не
принимает, поэтому там gpt-5.5: она уже работает с теми же инструментами у Семёна.

## Функции

14 дней, 14–27.12.2026, по `ai_usage_events`. «Стало» — те же токены по новым ценам.

| Группа | Расход было | Расход стало |
|---|---|---|
| `accurate` | 44,93 $ | 23,41 $ |
| `fast` | 4,83 $ | 2,94 $ |
| `tools` | 0,17 $ | 0,31 $ |
| Остальное (gpt-5.5, живой голос, векторы) | 26,25 $ | 26,25 $ |
| **Итого** | **76,18 $** | **52,91 $** |

| Функция | Где задана | Было | Роль |
|---|---|---|---|
| Сводка Анны по заказу | `lib/insight-agent.ts` | gpt-4.1 | accurate |
| Оценка разговора | `lib/training/talk-score.ts` | gpt-4o | accurate |
| Разбор дня менеджера | `lib/sales-rop/day-review.ts` | gpt-4o | accurate |
| Приоритеты заказов | `lib/prioritization.ts` | gpt-4o | accurate |
| Разбор звонков дня, план Романа, приветствие, сводка клиента | `lib/sales-rop/{call-review,chief,greeting,client-profile}.ts`, база: `sales_call_day_review`, `sales_rop_chief`, `sales_rop_greeting`, `sales_client_summary` | gpt-4o | accurate |
| Утренняя справка Тамары | база: `shtab_tamara_briefing` | gpt-4.1 | accurate |
| Блоки и программы Тамары | база: `shtab_tamara_blocks`, `shtab_tamara_program` | gpt-4o | accurate, через Responses API |
| Юридические: исполнительные, дела, договоры | `lib/legal-enforcement/extract.ts`, `lib/legal-matters/extract.ts`, `lib/legal/{contract-review,order-contract}.ts` | gpt-4o-mini | accurate |
| Генерация правила | `app/api/ai/generate-rule` | gpt-4-turbo-preview | accurate |
| Роман на планёрке ЦУ | `app/api/external/tseh/ask` | gpt-4o | tools |
| Чат менеджера с Семёном, заметка по заказу | `lib/sales-rop/assistant.ts`, база: `semen_manager_chat`, `sales_order_note` | gpt-4o | tools |
| Разбор писем | `lib/email/classify.ts` | gpt-4o-mini | fast |
| Оценка заказа: ТЗ, живой разговор, маршрут | `lib/okk-evaluator.ts` | gpt-4o-mini | fast |
| Расшифровка: автоответчик, роли, каналы | `lib/transcribe.ts`, `lib/transcription.ts` | gpt-4o-mini | fast |
| Смысловые правила, чек-лист | `lib/semantic.ts`, `lib/quality-control.ts`, база: `qc_checklist_audit` | gpt-4o-mini | fast |
| Маршрут отмен, привязка звонка, передача заказа | `lib/ai-router.ts`, `lib/call-binding.ts`, `lib/own-crm/transfer-review.ts` | gpt-4o-mini | fast |
| Советы, ответы на письма, лиды, развитие клиентов | `lib/sales-rop/{task-advisor,analyst,mail-reply,call-lead,anna-client-dev}.ts`, база: `sales_task_advisor`, `sales_client_analyst`, `sales_mail_reply`, `sales_call_lead`, `sales_call_lead_match`, `anna_client_dev_fit` | gpt-4o-mini | fast |
| Письма | `lib/own-crm/dev-letter.ts`, `lib/templates/ai-letter.ts`, `lib/order-mail/summary.ts`, `lib/order-relevance-email.ts` | gpt-4o-mini | fast |
| Виджет «Елена», лиды | `app/api/widget/chat`, `app/api/cron/lead-catcher`, `app/api/lead-catcher/proposals` | gpt-4o-mini | fast |
| Прочее | `lib/sales-bot/respond.ts`, `lib/productologist.ts`, `lib/salary/estimate-classifier.ts`, `lib/legal-consultant-ai.ts`, `app/api/ai/chat`, `lib/ai-balance.ts` | gpt-4o-mini | fast |

## Деньги в месяц

| Темп | Было | Станет |
|---|---|---|
| Как 14–27.12 | 163 $ | 113 $, максимум 120 $ |
| Как 22–27.12 (сводка Анны уже ночная) | 109 $ | 90 $, максимум 92 $ |

«Максимум» — если вся некэшированная часть запроса платно пишется в кэш (у gpt-6 запись
стоит 1,25 цены входа). Расчёт — по токенам старых моделей: новая может отвечать длиннее.
Юридические извлечения в `ai_usage_events` не пишутся, их в расчёте нет.

## Отличия новых моделей

- `max_tokens` → `max_completion_tokens`.
- Рассуждение у gpt-6 по умолчанию `medium`: дороже и съедает лимит ответа. Шлём `none` явно.
- `temperature`, `top_p`, `logprobs` — только без рассуждения. Если модель всё же откажет,
  клиент повторит запрос без температуры.
- Инструменты в chat.completions: Luna — только при `none`, Terra — только Responses API.
- `json_schema` поддержан; про `json_object` на страницах моделей не сказано — проверяет `--smoke`.
- Дообученных моделей в коде и в `ai_prompts` нет.

Источники (28.12.2026): developers.openai.com/api/docs — deprecations, pricing,
models/gpt-6-luna, models/gpt-6.1-terra, guides/latest-model/gpt-6-astra;
help.openai.com/en/articles/20001600.

## Что проверено, а что нет

Проверено: сборка, типы, все тесты, скрипт сравнения на поддельном сервере.
**28.12.2026 прогнано на настоящих моделях** (с «да» Андрея): `--smoke` без ошибок, сбоев 0 на
53 примерах. Почта и документы приставов — точнее старых. В сводке Анны ЛПР пропадал у 5 заказов из 9 —
задание уточнено, 29.12 два прогона по тем же заказам: имя есть у 9 из 9. Не проверены: оценка ОКК,
Семён, Тамара, судебные дела (документов в базе нет). Повтор платный — только с «да» Андрея:

```bash
npx tsx scripts/ai-models-compare.ts --smoke
```

```bash
npx tsx scripts/ai-models-compare.ts
```

Вторая команда сравнивает разбор писем, сводки, оценку звонков и юридические извлечения
(около 0,6 $, в базу не пишет, тексты клиентов на экран не выводит). Норма: сбоев 0,
«совпало со старой» не заметно хуже, чем «старая сама с собой». Расхождения смотреть глазами
через `--save=<папка вне репозитория>`.

## Выкатка

1. Обе команды выше прошли. `--smoke` с ошибкой — ветку в релиз не брать, сказать Андрею.
2. Накатить `migrations/20261228_ai_pricing_gpt6.sql` — иначе расход новых моделей пишется нулём.
3. Влить и выкатить.
4. На Vercel проверить `LEGAL_ENFORCEMENT_MODEL`, `LEGAL_MATTERS_MODEL`: если заданы — удалить.
5. Через час: `/settings/status`, расход по моделям, ошибки 400/404 в логах.
6. Через день-два, когда откат кода уже не нужен, поправить имена в базе. Раньше нельзя:
   прежний код не умеет звать gpt-6. Это косметика — код переводит имена сам.

```sql
UPDATE ai_prompts SET model = 'gpt-5.5'       WHERE key IN ('semen_manager_chat', 'sales_order_note') AND model = 'gpt-4o';
UPDATE ai_prompts SET model = 'gpt-6.1-terra' WHERE model IN ('gpt-4o', 'gpt-4.1');
UPDATE ai_prompts SET model = 'gpt-6-luna'    WHERE model = 'gpt-4o-mini';
```

## Откат

- **До 14.01.2027** — вернуть прежнюю сборку в Vercel (Instant Rollback) или `git revert`.
  Базу трогать не надо, если шаг 6 не сделан.
- **После 14.01.2027** старых моделей нет, прежняя сборка не поможет. Менять роль:
  `AI_MODEL_FAST=gpt-5.4-mini`, `AI_MODEL_ACCURATE=gpt-5.4` или `gpt-5.5` в Vercel и
  пересборка, либо одна строка в `lib/ai/models.ts`. Обе уже есть в `ai_model_pricing`,
  но дороже новых: быстрая примерно в 8 раз, точная в 3–6 раз.
- Поэтому выкатывать стоит с запасом до 14.01, а не в последний день.

## Следующий срок

26.02.2027 OpenAI отключает `whisper-1` (запасная расшифровка, когда не настроен свой сервер).

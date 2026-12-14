-- ============================================================================
-- Клиенты развития: Анна отбирает, Роман раздаёт (решение владельца 14.12.2026).
--
--   • Анна в фоне разбирает клиентов из пула развития (покупали, молчат больше
--     года, компания жива) и отмечает подходящих: «для развития: да/нет + почему».
--   • Роман утром берёт только отмеченных Анной и проверяет на сегодня: нет
--     заказа в рабочем статусе, не было звонка или письма за 60 дней, нет даты
--     контакта в будущем, Ярославу его не давали 90 дней. Прошедших — отдаёт
--     менеджеру развития.
--
-- Зачем: 14.12.2026 утренний план упал по таймауту базы (8 с у REST) на
-- подборе клиентов развития — тяжёлый отбор по всей базе шёл в 08:00. Теперь он
-- идёт в фоне у Анны, а Роман утром читает её отметки — сотни строк, а не всю
-- базу клиентов.
--
-- Новых таблиц нет: отметки Анны — колонки её же таблицы разборов клиентов
-- sales_client_insight. Всё аддитивно.
-- ============================================================================

ALTER TABLE public.sales_client_insight
    ADD COLUMN IF NOT EXISTS dev_candidate  jsonb,
    ADD COLUMN IF NOT EXISTS dev_queued_at  timestamptz,
    ADD COLUMN IF NOT EXISTS dev_fit        boolean,
    ADD COLUMN IF NOT EXISTS dev_reason     text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS dev_checked_at timestamptz;

COMMENT ON COLUMN public.sales_client_insight.dev_candidate  IS 'Клиент из пула развития (строка sales_client_dev_pick на момент отбора) — что разбирает Анна и что потом получает менеджер развития.';
COMMENT ON COLUMN public.sales_client_insight.dev_queued_at  IS 'Когда клиент попал Анне в разбор для развития.';
COMMENT ON COLUMN public.sales_client_insight.dev_fit        IS 'Решение Анны: подходит ли клиент для развития. NULL — ещё не разобран.';
COMMENT ON COLUMN public.sales_client_insight.dev_reason     IS 'Почему Анна так решила — одной-двумя фразами, видит менеджер развития.';
COMMENT ON COLUMN public.sales_client_insight.dev_checked_at IS 'Когда Анна разобрала клиента для развития.';

-- Очередь Анны: кто ждёт разбора.
CREATE INDEX IF NOT EXISTS idx_sales_client_insight_dev_queue
    ON public.sales_client_insight (dev_queued_at)
    WHERE dev_candidate IS NOT NULL AND dev_checked_at IS NULL;

-- Отмеченные Анной — то, что читает Роман утром.
CREATE INDEX IF NOT EXISTS idx_sales_client_insight_dev_fit
    ON public.sales_client_insight (dev_checked_at)
    WHERE dev_fit;

-- ----------------------------------------------------------------------------
-- Пул развития для Анны одним значением. Строк в пуле ~2,6 тыс., а REST
-- отдаёт не больше 1000 строк за раз; читать страницами — значит гонять
-- тяжёлый отбор трижды и упираться в лимит 8 с.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sales_client_dev_pool_snapshot(p_limit integer DEFAULT 10000)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
    SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]'::jsonb)
      FROM public.sales_client_dev_pick(ARRAY[]::bigint[], p_limit, 90) p;
$function$;

-- ----------------------------------------------------------------------------
-- Роман: из отмеченных Анной — кого можно отдать менеджеру развития сегодня.
--
-- Всё проверяется заново по живым данным, а не по снимку Анны: за дни между
-- её разбором и утром клиент мог прийти с заявкой или получить звонок.
--   • заказ в рабочем статусе (галочка «Рабочий» на доске статусов) — это
--     текущая сделка менеджера, её не трогаем;
--   • звонок или письмо по любому заказу клиента за p_touch_days дней — идут
--     переговоры;
--   • дата следующего контакта в будущем — её поставил менеджер, не перебиваем;
--   • новое обращение за 12 месяцев — клиент не молчит;
--   • клиент «не беспокоить» в снимке отношений;
--   • менеджеру развития его уже давали за p_norepeat_days дней.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sales_client_dev_ready(
    p_dev_ids        bigint[],
    p_limit          integer,
    p_norepeat_days  integer DEFAULT 90,
    p_touch_days     integer DEFAULT 60
)
 RETURNS TABLE(group_key text, client_key text, client_name text, client_manager_id bigint, sphere_name text,
               orders_count integer, total_summ numeric, days_since integer, own_categories text[],
               suggest_categories text[], last_order_id bigint, last_order_number text, card_ids bigint[],
               entities integer, entity_names text[], anna_reason text)
 LANGUAGE plpgsql
 STABLE
AS $function$
BEGIN
    -- Текст запроса собирается со значениями, а не с параметрами: план
    -- строится под настоящие числа. С параметрами та же выборка у соседней
    -- функции шла в десятки раз дольше (14.12.2026).
    RETURN QUERY EXECUTE format($q$
        WITH working AS (
            SELECT s.code FROM public.status_settings s WHERE s.is_working
        ),
        given AS (
            SELECT coalesce(array_agg(DISTINCT t.client_card_id::bigint), ARRAY[]::bigint[]) AS cards
              FROM public.sales_rop_task t
             WHERE t.manager_id = ANY (%L::bigint[])
               AND t.reason_code = 'development'
               AND t.client_card_id IS NOT NULL
               AND t.plan_date >= current_date - %s
        ),
        marked AS (
            SELECT i.client_key, i.dev_reason, i.dev_candidate AS c,
                   ARRAY(SELECT jsonb_array_elements_text(coalesce(i.dev_candidate->'card_ids', '[]'::jsonb))::bigint) AS cards
              FROM public.sales_client_insight i
             WHERE i.dev_fit AND i.dev_candidate IS NOT NULL
        ),
        ok AS (
            SELECT m.*
              FROM marked m, given g
             WHERE cardinality(m.cards) > 0
               AND NOT (m.cards && g.cards)
               AND NOT EXISTS (
                     SELECT 1 FROM public.orders o
                      WHERE o.customer_id = ANY (m.cards) AND o.crm_deleted_at IS NULL
                        AND (o.status IN (SELECT code FROM working)
                             OR o.data_kontakta > current_date
                             OR o.created_at >= now() - interval '12 months'))
               AND NOT EXISTS (
                     SELECT 1 FROM public.sales_client_relation r
                      WHERE r.client_key IN (SELECT coalesce(nullif(trim(coalesce(c.inn, '')), ''), 'cust:' || c.id::text)
                                               FROM public.clients c WHERE c.id = ANY (m.cards))
                        AND r.muted)
               AND NOT EXISTS (
                     SELECT 1 FROM public.orders o
                       JOIN public.call_order_matches cm ON cm.retailcrm_order_id = o.order_id AND cm.match_type <> 'ai_suggested'
                       JOIN public.raw_telphin_calls t ON upper(t.telphin_call_id) = upper(cm.telphin_call_id)
                      WHERE o.customer_id = ANY (m.cards)
                        AND t.started_at >= now() - make_interval(days => %s))
               AND NOT EXISTS (
                     SELECT 1 FROM public.orders o
                       JOIN public.outgoing_emails e ON e.order_number = o.number
                      WHERE o.customer_id = ANY (m.cards)
                        AND e.sent_at >= now() - make_interval(days => %s))
               AND NOT EXISTS (
                     SELECT 1 FROM public.orders o
                       JOIN public.order_email_sends e ON e.order_number = o.number
                      WHERE o.customer_id = ANY (m.cards)
                        AND e.created_at >= now() - make_interval(days => %s))
        )
        SELECT (ok.c->>'group_key'), ok.client_key, (ok.c->>'client_name'),
               (ok.c->>'client_manager_id')::bigint, (ok.c->>'sphere_name'),
               (ok.c->>'orders_count')::int, (ok.c->>'total_summ')::numeric,
               (current_date - (ok.c->>'last_purchase_on')::date),
               ARRAY(SELECT jsonb_array_elements_text(coalesce(ok.c->'own_categories', '[]'::jsonb))),
               ARRAY(SELECT jsonb_array_elements_text(coalesce(ok.c->'suggest_categories', '[]'::jsonb))),
               (ok.c->>'last_order_id')::bigint, (ok.c->>'last_order_number'), ok.cards,
               coalesce((ok.c->>'entities')::int, 1),
               ARRAY(SELECT jsonb_array_elements_text(coalesce(ok.c->'entity_names', '[]'::jsonb))),
               ok.dev_reason
          FROM ok
         ORDER BY ((ok.c->>'orders_count')::int >= 2) DESC, (ok.c->>'total_summ')::numeric DESC NULLS LAST
         LIMIT %s
    $q$, p_dev_ids, greatest(p_norepeat_days, 0), greatest(p_touch_days, 0), greatest(p_touch_days, 0),
       greatest(p_touch_days, 0), greatest(p_limit, 0));
END;
$function$;

-- ----------------------------------------------------------------------------
-- «Кого ведёт менеджер развития»: карточки выданных ему клиентов вместе со
-- всеми карточками их группы (дубли по ИНН, группа компаний).
--
-- Раньше группа считалась заново по всей базе клиентов и заказов
-- (client_dev_group_keys) — 0,4–12 с, и вместе с подбором это уронило
-- утренний план 14.12.2026. Теперь группа берётся из снимка, с которым клиент
-- попал к Анне (dev_candidate.card_ids): выданный клиент всегда оттуда.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sales_client_dev_busy_cards(
    p_dev_ids  bigint[],
    p_days     integer DEFAULT 90
)
 RETURNS bigint[]
 LANGUAGE sql
 STABLE
AS $function$
    WITH given AS (
        SELECT DISTINCT t.client_card_id::bigint AS card_id
          FROM public.sales_rop_task t
         WHERE t.manager_id = ANY (p_dev_ids)
           AND t.reason_code = 'development'
           AND t.client_card_id IS NOT NULL
           AND t.plan_date >= current_date - p_days
    ),
    grp AS (
        SELECT jsonb_array_elements_text(i.dev_candidate->'card_ids')::bigint AS card_id
          FROM public.sales_client_insight i
         WHERE i.dev_candidate IS NOT NULL
           AND EXISTS (SELECT 1 FROM given g
                        WHERE i.dev_candidate->'card_ids' @> to_jsonb(g.card_id))
    )
    SELECT coalesce(array_agg(DISTINCT x.card_id), ARRAY[]::bigint[])
      FROM (SELECT card_id FROM given UNION SELECT card_id FROM grp) x;
$function$;

-- ----------------------------------------------------------------------------
-- Инструкция Анны для отбора. Правится в «Настройки → ИИ-инструменты» без
-- выкатки; здесь — первая версия.
-- ----------------------------------------------------------------------------
INSERT INTO public.ai_prompts (key, description, system_prompt, model, temperature, max_tokens, is_active)
VALUES (
    'anna_client_dev_fit',
    'Анна: подходит ли клиент для развития (звонок менеджера по развитию клиентов)',
    $p$Ты — Анна, бизнес-аналитик завода металлоконструкций ЗМК. Перед тобой досье клиента, который раньше покупал у завода, а больше года ничего не заказывал. Менеджер по развитию клиентов может позвонить ему и спросить, что ещё изготовить. Реши, стоит ли тратить на этот звонок время.

Важно: молчание больше года — это и есть повод для звонка, а не причина отказать. Всех клиентов тебе дают именно такими. Не пиши «не покупал больше года» как довод против.

Подходит, если по досье видно, что клиенту снова может понадобиться наша продукция: покупал больше одного раза или на заметную сумму, организация работает в сфере, где такое оборудование нужно регулярно (производство, склад, лаборатория, мастерские, сеть объектов). Клиента с несколькими покупками по умолчанию считай подходящим, если нет явной причины ниже.

Не подходит, только если есть явная причина:
- одна небольшая покупка, и по досье видно, что повторной потребности нет (частное лицо, разовый проект, подарок);
- в комментариях или разговорах клиент прямо просил не звонить или больше не работать с нами, был неурегулированный конфликт или рекламация;
- клиент — посредник, который сам перепродаёт, а конечного заказчика не видно;
- компания закрывается, переехала или ушла из этой сферы — так сказано в досье.

«Купили в другом месте» по одному из заказов — не причина отказать постоянному клиенту: звонок как раз чтобы вернуть его.

Ничего не додумывай: опирайся только на то, что есть в досье. Наших сотрудников клиентом не считай.

Ответь строго JSON: {"fit": true или false, "reason": "одна-две фразы по-русски: почему, с опорой на факты из досье"}.$p$,
    'gpt-4o-mini',
    0.2,
    300,
    true
)
ON CONFLICT (key) DO NOTHING;

-- Настройки (правятся в «Настройки ИИ-РОПа» → «Развитие клиентов»).
INSERT INTO public.sales_rop_settings (key, value, comment) VALUES
    ('client_dev_touch_days', '60', 'Сколько дней после звонка или письма клиента не отдавать менеджеру развития (владелец 14.12.2026).'),
    ('client_dev_anna_batch', '20', 'Сколько клиентов Анна разбирает для развития за один запуск.')
ON CONFLICT (key) DO NOTHING;

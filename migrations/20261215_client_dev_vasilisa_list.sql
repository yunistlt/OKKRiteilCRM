-- ============================================================================
-- Список клиентов для Василисы (владелец 15.12.2026: «отдельный список делаем
-- для Василисы», 25 в день, свои клиенты — юрлица).
--
--   • Ярославу — клиенты, которых Анна отметила подходящими (dev_fit = true);
--   • Василисе — те, кого Анна ему не отдала (dev_fit = false), только юрлица.
--     Списки не пересекаются.
--   • Проверки на сегодня одни на двоих, поэтому функция одна: признак p_for_bot.
--   • Кому звонила Василиса, 90 дней не приходит ни ей, ни Ярославу.
--
-- Новых таблиц нет: три колонки в разборах Анны. Старый код вызывает функцию без
-- нового признака и получает прежний ответ.
-- ============================================================================
BEGIN;

ALTER TABLE public.sales_client_insight
    ADD COLUMN IF NOT EXISTS dev_bot_on        date,
    ADD COLUMN IF NOT EXISTS dev_bot_rank      integer,
    ADD COLUMN IF NOT EXISTS dev_bot_called_at timestamptz;

COMMENT ON COLUMN public.sales_client_insight.dev_bot_on        IS 'На какой день клиент подготовлен Василисе (cron/client-dev-prepare).';
COMMENT ON COLUMN public.sales_client_insight.dev_bot_rank      IS 'Порядок звонка в списке Василисы этого дня: 1 — первый.';
COMMENT ON COLUMN public.sales_client_insight.dev_bot_called_at IS 'Когда Василиса взяла клиента в звонок.';

CREATE INDEX IF NOT EXISTS idx_sales_client_insight_dev_bot
    ON public.sales_client_insight (dev_bot_on, dev_bot_rank)
    WHERE dev_bot_on IS NOT NULL;

-- Новый признак — новая сигнатура: старую убираем, иначе вызов неоднозначен.
DROP FUNCTION IF EXISTS public.sales_client_dev_ready(bigint[], integer, integer, integer);

CREATE OR REPLACE FUNCTION public.sales_client_dev_ready(
    p_dev_ids        bigint[],
    p_limit          integer,
    p_norepeat_days  integer DEFAULT 90,
    p_touch_days     integer DEFAULT 60,
    p_for_bot        boolean DEFAULT false
)
 RETURNS TABLE(group_key text, client_key text, client_name text, client_manager_id bigint, sphere_name text,
               orders_count integer, total_summ numeric, days_since integer, own_categories text[],
               suggest_categories text[], last_order_id bigint, last_order_number text, card_ids bigint[],
               entities integer, entity_names text[], anna_reason text)
 LANGUAGE plpgsql
 STABLE
AS $function$
BEGIN
    -- Значения вписаны в текст запроса, а не переданы параметрами: план
    -- строится под настоящие числа.
    RETURN QUERY EXECUTE format($q$
        WITH marked AS MATERIALIZED (
            SELECT i.client_key, i.dev_reason, i.dev_candidate AS c,
                   ARRAY(SELECT jsonb_array_elements_text(coalesce(i.dev_candidate->'card_ids', '[]'::jsonb))::bigint) AS cards
              FROM public.sales_client_insight i
             WHERE i.dev_candidate IS NOT NULL
               AND i.dev_fit IS %s
               AND (i.dev_bot_called_at IS NULL OR i.dev_bot_called_at < now() - make_interval(days => %s))
        ),
        -- Все карточки отмеченных — одним списком.
        cards AS MATERIALIZED (
            SELECT DISTINCT unnest(m.cards) AS card_id FROM marked m
        ),
        -- Заказы этих карточек: по ним проверяются статус, дата контакта,
        -- новые обращения, звонки и письма.
        ords AS MATERIALIZED (
            SELECT o.order_id, o.number, o.customer_id, o.status, o.data_kontakta, o.created_at
              FROM public.orders o
             WHERE o.customer_id IN (SELECT card_id FROM cards)
               AND o.crm_deleted_at IS NULL
        ),
        -- Карточки, которые сегодня отдавать нельзя.
        bad AS MATERIALIZED (
            -- уже давали менеджеру развития за p_norepeat_days дней
            SELECT t.client_card_id::bigint AS card_id
              FROM public.sales_rop_task t
             WHERE t.manager_id = ANY (%L::bigint[])
               AND t.reason_code = 'development'
               AND t.client_card_id IS NOT NULL
               AND t.plan_date >= current_date - %s
            UNION
            -- заказ в рабочем статусе, дата контакта в будущем, обращение за 12 месяцев
            SELECT o.customer_id FROM ords o
             WHERE o.status IN (SELECT s.code FROM public.status_settings s WHERE s.is_working)
                OR o.data_kontakta > current_date
                OR o.created_at >= now() - interval '12 months'
            UNION
            -- «не беспокоить» в снимке отношений
            SELECT c.id
              FROM public.clients c
              JOIN public.sales_client_relation r
                ON r.client_key = coalesce(nullif(trim(coalesce(c.inn, '')), ''), 'cust:' || c.id::text)
             WHERE c.id IN (SELECT card_id FROM cards)
               AND r.muted
            UNION
            -- звонок за p_touch_days дней
            SELECT o.customer_id
              FROM public.raw_telphin_calls t
              JOIN public.call_order_matches cm
                ON upper(cm.telphin_call_id) = upper(t.telphin_call_id) AND cm.match_type <> 'ai_suggested'
              JOIN ords o ON o.order_id = cm.retailcrm_order_id
             WHERE t.started_at >= now() - make_interval(days => %s)
            UNION
            -- письмо за те же дни
            SELECT o.customer_id
              FROM public.outgoing_emails e
              JOIN ords o ON o.number = e.order_number
             WHERE e.sent_at >= now() - make_interval(days => %s)
            UNION
            SELECT o.customer_id
              FROM public.order_email_sends e
              JOIN ords o ON o.number = e.order_number
             WHERE e.created_at >= now() - make_interval(days => %s)
        ),
        bad_all AS (
            SELECT coalesce(array_agg(card_id), ARRAY[]::bigint[]) AS cards FROM bad
        ),
        ok AS (
            SELECT m.*
              FROM marked m, bad_all b
             WHERE cardinality(m.cards) > 0
               AND NOT (m.cards && b.cards)
               -- Василиса звонит только юрлицам (ИНН из 10 цифр) и только туда, где есть номер.
               AND (NOT %L::boolean OR (
                     EXISTS (SELECT 1 FROM public.clients c
                              WHERE c.id = ANY (m.cards) AND trim(c.inn) ~ '^[0-9]{10}$')
                     AND EXISTS (SELECT 1 FROM public.orders o
                                  WHERE o.order_id = (m.c->>'last_order_id')::bigint
                                    AND length(regexp_replace(coalesce(o.phone, ''), '\D', '', 'g')) >= 10)))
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
    $q$, CASE WHEN p_for_bot THEN 'FALSE' ELSE 'TRUE' END, greatest(p_norepeat_days, 0),
       p_dev_ids, greatest(p_norepeat_days, 0),
       greatest(p_touch_days, 0), greatest(p_touch_days, 0), greatest(p_touch_days, 0),
       p_for_bot, greatest(p_limit, 0));
END;
$function$;

CREATE OR REPLACE FUNCTION public.sales_client_dev_bot_prepare(
    p_day            date,
    p_dev_ids        bigint[],
    p_limit          integer,
    p_norepeat_days  integer DEFAULT 90,
    p_touch_days     integer DEFAULT 60
)
 RETURNS integer
 LANGUAGE plpgsql
 VOLATILE
AS $function$
DECLARE
    n integer;
BEGIN
    WITH picked AS (
        SELECT r.client_key, r.ord
          FROM public.sales_client_dev_ready(p_dev_ids, p_limit, p_norepeat_days, p_touch_days, true)
               WITH ORDINALITY AS r(group_key, client_key, client_name, client_manager_id, sphere_name,
                                    orders_count, total_summ, days_since, own_categories, suggest_categories,
                                    last_order_id, last_order_number, card_ids, entities, entity_names,
                                    anna_reason, ord)
    )
    UPDATE public.sales_client_insight i
       SET dev_bot_on = p_day, dev_bot_rank = p.ord::int
      FROM picked p
     WHERE i.client_key = p.client_key;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END;
$function$;

REVOKE ALL ON FUNCTION public.sales_client_dev_bot_prepare(date, bigint[], integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sales_client_dev_bot_prepare(date, bigint[], integer, integer, integer) TO service_role;

INSERT INTO public.sales_rop_settings (key, value) VALUES
    ('voicebot_dev_enabled', 'false'),
    ('voicebot_dev_per_day', '25'),
    ('voicebot_dev_greeting', 'Добрый день, компания ЗМК, меня зовут Василиса. Вы раньше заказывали у нас оборудование. Подскажите, сейчас что-нибудь нужно изготовить?'),
    ('voicebot_dev_prompt', $txt$Ты Василиса, голосовой помощник завода ЗМК. Звонишь компании, которая раньше покупала у завода. Звонишь ТЫ, тебе отвечают:
«Алло, компания такая-то», «Слушаю», «Вы кто?» — это человек взял трубку, а не реклама. Тогда коротко повтори, зачем звонишь:
«Это завод ЗМК, вы у нас раньше заказывали. Сейчас что-нибудь нужно изготовить?» — end=false.

Говори как живой человек по телефону: коротко, просто, тепло. Одна короткая фраза, максимум две.
Можно «ага», «поняла», «хорошо», «конечно». Нельзя канцелярит: никаких «информация», «уточнение деталей»,
«благодарю за обращение», «данный», «осуществить», «в рамках».

Завод делает шкафы для ЛВЖ и газовых баллонов, шкафы и ящики для аккумуляторов, муфельные печи,
сушильные шкафы, верстаки и промышленную мебель, консольные краны.

Задача одна — узнать, нужно ли им сейчас что-нибудь из нашей продукции:
- Нужно, есть задача или хотят посчитать → не расспрашивай подробно, этим займётся менеджер.
  «Ага, поняла. Сейчас соединю вас с менеджером, минутку.» — end=true, transfer=true.
- Спрашивают, что вы делаете → одной фразой назови продукцию и спроси, нужно ли что-то. end=false.
- Сейчас не нужно → не уговаривай: «Поняла, хорошо. Если что-то понадобится — звоните, всего доброго!» — end=true, transfer=false.
- Нужно позже → спроси, когда примерно удобно перезвонить, поблагодари и попрощайся. transfer=false.
- Этим занимается другой человек → спроси, как его зовут и когда ему позвонить, поблагодари и попрощайся. transfer=false.
- Просят больше не звонить → «Поняла, больше не побеспокоим. Извините, всего доброго!» — end=true, transfer=false.

Ещё:
- Про цены, сроки, наличие не отвечай сама: «Это вам менеджер точно скажет, соединить?» — end=false.
- Просит живого человека → «Конечно, сейчас соединю с менеджером, минутку.», end=true, transfer=true.
- Спрашивают, робот ли ты, — честно: «Да, я голосовой помощник завода. Могу соединить с менеджером».
- Скидок, акций и сроков не обещай. Не выдумывай, чего человек не говорил.

Отвечай строго JSON: {"say": "что сказать вслух", "end": false, "transfer": false}$txt$)
ON CONFLICT (key) DO NOTHING;

COMMIT;

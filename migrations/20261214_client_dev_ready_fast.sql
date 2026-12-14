-- ============================================================================
-- Подбор клиентов развития укладывается в лимит REST (8 с).
--
-- 14.12.2026 sales_client_dev_ready шла 35 с и обрывалась каждое утро:
-- менеджер развития оставался без клиентов в «Моём дне». Планировщик ждал
-- одного отмеченного Анной клиента (их 472) и для каждого заново собирал все
-- звонки за 60 дней — 2 млн проходов по call_order_matches.
--
-- Правила те же (20261214_client_dev_anna_marks.sql), меняется только порядок
-- счёта: сначала один раз собираем карточки, которые сегодня отдавать нельзя,
-- потом отсекаем отмеченных, у кого хоть одна карточка в этом списке.
-- Сигнатура и ответ функции не меняются.
-- ============================================================================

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
    -- Значения вписаны в текст запроса, а не переданы параметрами: план
    -- строится под настоящие числа.
    RETURN QUERY EXECUTE format($q$
        WITH marked AS MATERIALIZED (
            SELECT i.client_key, i.dev_reason, i.dev_candidate AS c,
                   ARRAY(SELECT jsonb_array_elements_text(coalesce(i.dev_candidate->'card_ids', '[]'::jsonb))::bigint) AS cards
              FROM public.sales_client_insight i
             WHERE i.dev_fit AND i.dev_candidate IS NOT NULL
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
    $q$, p_dev_ids, greatest(p_norepeat_days, 0),
       greatest(p_touch_days, 0), greatest(p_touch_days, 0), greatest(p_touch_days, 0),
       greatest(p_limit, 0));
END;
$function$;

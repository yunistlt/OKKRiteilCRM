-- ============================================================================
-- Дата следующего контакта в развитии клиентов (владелец 16.12.2026).
--
-- «ОФИС-СНАБ»: Матвеева 11.12 поставила дату 14.07.2027, а 15.12 клиента выдали
-- Ярославу. «Агромакс»: Ярослав поставил 01.02.2027, но план развития на эту
-- дату не смотрел, и клиент в феврале не вернулся бы.
--
--   1. Клиента с будущей датой не отдаём ни менеджеру развития, ни Василисе.
--   2. В назначенный день клиент возвращается тому, кто дату поставил.
--   3. «Перенести без звонка» — отметка в итоге контакта.
--
-- Новых таблиц нет: две колонки в итогах контакта, одна функция и новая версия
-- sales_client_dev_ready (тело снято с живой базы 16.12.2026).
-- ============================================================================
BEGIN;

ALTER TABLE public.client_contact_notes ADD COLUMN IF NOT EXISTS manager_id bigint;
ALTER TABLE public.client_contact_notes ADD COLUMN IF NOT EXISTS without_call boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.client_contact_notes.manager_id IS 'Менеджер, который записал итог: ему клиент вернётся в назначенный день.';
COMMENT ON COLUMN public.client_contact_notes.without_call IS 'Перенесено без звонка: задача дня закрыта, в контакты не засчитывается.';

-- Итоги, записанные до этой колонки менеджером развития.
UPDATE public.client_contact_notes SET manager_id = 139
 WHERE manager_id IS NULL AND author = 'Системный администратор Ярослав';

CREATE OR REPLACE FUNCTION public.sales_client_dev_due(p_dev_ids bigint[], p_today date)
 RETURNS TABLE(manager_id bigint, client_id bigint, due_on date, comment text,
               order_id bigint, order_number text, client_name text, amount numeric, reason_text text)
 LANGUAGE sql
 STABLE
AS $function$
    SELECT n.manager_id, n.client_id, n.next_contact_at, n.comment,
           src.order_id, src.order_number, src.client, src.amount, src.reason_text
      -- Решает последний итог по клиенту, кто бы его ни записал.
      FROM (SELECT DISTINCT ON (x.client_id) x.client_id, x.next_contact_at, x.comment, x.created_at,
                   -- Кто записал — не указано: тот, у кого клиент стоял в плане в этот день.
                   coalesce(x.manager_id, (SELECT t.manager_id FROM public.sales_rop_task t
                                            WHERE t.client_card_id = x.client_id AND t.manager_id = ANY (p_dev_ids)
                                              AND t.reason_code = 'development'
                                              AND t.plan_date = (x.created_at AT TIME ZONE 'Europe/Moscow')::date
                                            LIMIT 1)) AS manager_id
              FROM public.client_contact_notes x
             ORDER BY x.client_id, x.created_at DESC, x.id DESC) n
      JOIN public.clients c ON c.id = n.client_id
      CROSS JOIN LATERAL (
            SELECT * FROM (
                (SELECT 1 AS pri, t.order_id::bigint AS order_id, t.order_number::text AS order_number,
                        t.client::text AS client, t.amount::numeric AS amount, t.reason_text::text AS reason_text
                   FROM public.sales_rop_task t
                  WHERE t.manager_id = n.manager_id AND t.client_card_id = n.client_id
                    AND t.reason_code = 'development' AND t.plan_date < p_today
                  ORDER BY t.plan_date DESC LIMIT 1)
                UNION ALL
                -- Задачи не было: менеджер открыл карточку сам.
                (SELECT 2, o.order_id::bigint, o.number::text, c.company_name::text, o.totalsumm::numeric, NULL
                   FROM public.orders o
                  WHERE o.customer_id = n.client_id AND o.crm_deleted_at IS NULL
                  ORDER BY o.created_at DESC LIMIT 1)
            ) u ORDER BY u.pri LIMIT 1) src
     WHERE n.manager_id = ANY (p_dev_ids)
       AND n.next_contact_at <= p_today
       -- На эту дату клиента уже выдавали; несделанное переносит «Мой день».
       AND NOT EXISTS (SELECT 1 FROM public.sales_rop_task t
                        WHERE t.manager_id = n.manager_id AND t.client_card_id = n.client_id
                          AND t.reason_code = 'development' AND t.plan_date >= n.next_contact_at)
       -- Заказ уже в работе или заведён после этого итога — клиента ведёт менеджер заказа.
       AND NOT EXISTS (SELECT 1 FROM public.orders o
                        WHERE o.customer_id = n.client_id AND o.crm_deleted_at IS NULL
                          AND (o.created_at > n.created_at
                               OR o.status IN (SELECT s.code FROM public.status_settings s WHERE s.is_working)))
       AND NOT EXISTS (SELECT 1 FROM public.sales_client_relation r
                        WHERE r.client_key = coalesce(nullif(trim(coalesce(c.inn, '')), ''), 'cust:' || c.id::text)
                          AND r.muted)
     ORDER BY n.next_contact_at, n.client_id
$function$;

REVOKE ALL ON FUNCTION public.sales_client_dev_due(bigint[], date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sales_client_dev_due(bigint[], date) TO service_role;

CREATE OR REPLACE FUNCTION public.sales_client_dev_ready(p_dev_ids bigint[], p_limit integer, p_norepeat_days integer DEFAULT 90, p_touch_days integer DEFAULT 60, p_for_bot boolean DEFAULT false)
 RETURNS TABLE(group_key text, client_key text, client_name text, client_manager_id bigint, sphere_name text, orders_count integer, total_summ numeric, days_since integer, own_categories text[], suggest_categories text[], last_order_id bigint, last_order_number text, card_ids bigint[], entities integer, entity_names text[], anna_reason text)
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
    v_stop   text[];
    v_mail   text[];
    v_skip   text;
    v_deal   text[];
BEGIN
    SELECT string_to_array(replace(max(value) FILTER (WHERE key = 'client_dev_stop_statuses'), ' ', ''), ','),
           string_to_array(replace(max(value) FILTER (WHERE key = 'client_dev_public_mail'), ' ', ''), ','),
           max(value) FILTER (WHERE key = 'client_dev_skip_items')
      INTO v_stop, v_mail, v_skip
      FROM public.sales_rop_settings;
    -- Что считается состоявшейся сделкой — из настроек зарплаты, как в client_dev_pool.
    SELECT array_agg(elem) INTO v_deal
      FROM (SELECT sc.value FROM public.salary_config sc
             WHERE sc.key = 'deal_statuses' AND sc.effective_from <= now()
             ORDER BY sc.effective_from DESC LIMIT 1) latest,
           LATERAL jsonb_array_elements_text(latest.value) AS elem;

    -- Значения вписаны в текст запроса, а не переданы параметрами: план
    -- строится под настоящие числа.
    RETURN QUERY EXECUTE format($q$
        WITH marked AS MATERIALIZED (
            SELECT i.client_key, i.dev_reason, i.dev_candidate AS c,
                   ARRAY(SELECT jsonb_array_elements_text(coalesce(i.dev_candidate->'card_ids', '[]'::jsonb))::bigint) AS cards
              FROM public.sales_client_insight i
             WHERE i.dev_candidate IS NOT NULL
               AND i.dev_fit IS %1$s
               AND i.dev_stop IS NOT TRUE
               AND (i.dev_bot_called_at IS NULL OR i.dev_bot_called_at < now() - make_interval(days => %2$s))
        ),
        -- Все карточки отмеченных — одним списком.
        cards AS MATERIALIZED (
            SELECT DISTINCT unnest(m.cards) AS card_id FROM marked m
        ),
        -- Заказы этих карточек: по ним проверяются статус, дата контакта,
        -- новые обращения, звонки и письма.
        ords AS MATERIALIZED (
            SELECT o.order_id, o.number, o.customer_id, o.status, o.data_kontakta, o.created_at,
                   regexp_replace(coalesce(o.phone, ''), '\D', '', 'g') AS digits,
                   lower(trim(coalesce(o.email, ''))) AS email,
                   coalesce(o.items_text, '') AS items, coalesce(o.typ_castomer, '') AS kind
              FROM public.orders o
             WHERE o.customer_id IN (SELECT card_id FROM cards)
               AND o.crm_deleted_at IS NULL
        ),
        -- Все заявки за 12 месяцев, чья бы карточка ни была.
        fresh AS MATERIALIZED (
            SELECT right(regexp_replace(coalesce(o.phone, ''), '\D', '', 'g'), 10) AS tail,
                   lower(trim(coalesce(o.email, ''))) AS email
              FROM public.orders o
             WHERE o.created_at >= now() - interval '12 months'
               AND o.crm_deleted_at IS NULL
        ),
        -- Карточки, которые сегодня отдавать нельзя.
        bad AS MATERIALIZED (
            -- уже давали менеджеру развития за p_norepeat_days дней
            SELECT t.client_card_id::bigint AS card_id
              FROM public.sales_rop_task t
             WHERE t.manager_id = ANY (%3$L::bigint[])
               AND t.reason_code = 'development'
               AND t.client_card_id IS NOT NULL
               AND t.plan_date >= current_date - %2$s
            UNION
            -- заказ в рабочем статусе или в рекламации, дата контакта в будущем, обращение за 12 месяцев
            SELECT o.customer_id FROM ords o
             WHERE o.status IN (SELECT s.code FROM public.status_settings s WHERE s.is_working)
                OR o.status = ANY (%6$L::text[])
                OR o.data_kontakta > current_date
                OR o.created_at >= now() - interval '12 months'
            UNION
            -- та же компания обратилась за 12 месяцев под другой карточкой: телефон, почта, домен
            SELECT o.customer_id FROM ords o
             WHERE length(o.digits) >= 10
               AND right(o.digits, 10) IN (SELECT f.tail FROM fresh f WHERE length(f.tail) = 10)
            UNION
            SELECT o.customer_id FROM ords o
             WHERE o.email LIKE '%%@%%'
               AND o.email IN (SELECT f.email FROM fresh f)
            UNION
            SELECT o.customer_id FROM ords o
             WHERE o.email LIKE '%%@%%'
               AND split_part(o.email, '@', 2) <> ALL (%7$L::text[])
               AND split_part(o.email, '@', 2) IN (SELECT split_part(f.email, '@', 2) FROM fresh f WHERE f.email LIKE '%%@%%')
            UNION
            -- «не беспокоить» в снимке отношений
            SELECT c.id
              FROM public.clients c
              JOIN public.sales_client_relation r
                ON r.client_key = coalesce(nullif(trim(coalesce(c.inn, '')), ''), 'cust:' || c.id::text)
             WHERE c.id IN (SELECT card_id FROM cards)
               AND (r.muted
                    -- дату следующего контакта поставил человек, и она не наступила
                    OR (r.next_contact_manual AND r.next_contact_at > current_date))
            UNION
            -- то же по последнему итогу контакта из карточки клиента
            SELECT n.client_id
              FROM (SELECT DISTINCT ON (x.client_id) x.client_id, x.next_contact_at
                      FROM public.client_contact_notes x
                     WHERE x.client_id IN (SELECT card_id FROM cards)
                     ORDER BY x.client_id, x.created_at DESC, x.id DESC) n
             WHERE n.next_contact_at > current_date
            UNION
            -- звонок за p_touch_days дней
            SELECT o.customer_id
              FROM public.raw_telphin_calls t
              JOIN public.call_order_matches cm
                ON upper(cm.telphin_call_id) = upper(t.telphin_call_id) AND cm.match_type <> 'ai_suggested'
              JOIN ords o ON o.order_id = cm.retailcrm_order_id
             WHERE t.started_at >= now() - make_interval(days => %4$s)
            UNION
            -- письмо за те же дни
            SELECT o.customer_id
              FROM public.outgoing_emails e
              JOIN ords o ON o.number = e.order_number
             WHERE e.sent_at >= now() - make_interval(days => %4$s)
            UNION
            SELECT o.customer_id
              FROM public.order_email_sends e
              JOIN ords o ON o.number = e.order_number
             WHERE e.created_at >= now() - make_interval(days => %4$s)
        ),
        bad_all AS (
            SELECT coalesce(array_agg(card_id), ARRAY[]::bigint[]) AS cards FROM bad
        ),
        -- Покупки оборудования, где есть нормальный номер: 10 цифр или 11 с 7/8 в начале.
        buys AS MATERIALIZED (
            SELECT o.customer_id, o.order_id, o.number, o.created_at
              FROM ords o
             WHERE o.status = ANY (%8$L::text[])
               AND o.kind NOT LIKE 'cex_uspex%%'
               AND o.items !~* %9$L
               AND o.digits ~ '^([78][0-9]{10}|[3489][0-9]{9})$'
        ),
        ok AS (
            SELECT m.*, b1.order_id AS buy_id, b1.number AS buy_number
              FROM marked m
              CROSS JOIN bad_all b
              -- Нет такой покупки — звонить некому или не о чем.
              CROSS JOIN LATERAL (
                    SELECT x.order_id, x.number FROM buys x
                     WHERE x.customer_id = ANY (m.cards)
                     ORDER BY x.created_at DESC LIMIT 1) b1
             WHERE cardinality(m.cards) > 0
               AND NOT (m.cards && b.cards)
               -- Василиса звонит только юрлицам (ИНН из 10 цифр).
               AND (NOT %5$L::boolean OR EXISTS (
                     SELECT 1 FROM public.clients c
                      WHERE c.id = ANY (m.cards) AND trim(c.inn) ~ '^[0-9]{10}$'))
        )
        SELECT (ok.c->>'group_key'), ok.client_key, (ok.c->>'client_name'),
               (ok.c->>'client_manager_id')::bigint, (ok.c->>'sphere_name'),
               (ok.c->>'orders_count')::int, (ok.c->>'total_summ')::numeric,
               (current_date - (ok.c->>'last_purchase_on')::date),
               ARRAY(SELECT jsonb_array_elements_text(coalesce(ok.c->'own_categories', '[]'::jsonb))),
               ARRAY(SELECT jsonb_array_elements_text(coalesce(ok.c->'suggest_categories', '[]'::jsonb))),
               ok.buy_id, ok.buy_number, ok.cards,
               coalesce((ok.c->>'entities')::int, 1),
               ARRAY(SELECT jsonb_array_elements_text(coalesce(ok.c->'entity_names', '[]'::jsonb))),
               ok.dev_reason
          FROM ok
         ORDER BY ((ok.c->>'orders_count')::int >= 2) DESC, (ok.c->>'total_summ')::numeric DESC NULLS LAST
         LIMIT %10$s
    $q$, CASE WHEN p_for_bot THEN 'FALSE' ELSE 'TRUE' END, greatest(p_norepeat_days, 0),
       p_dev_ids, greatest(p_touch_days, 0), p_for_bot, coalesce(v_stop, ARRAY[]::text[]),
       coalesce(v_mail, ARRAY[]::text[]), coalesce(v_deal, ARRAY[]::text[]),
       coalesce(nullif(v_skip, ''), '^$a'), greatest(p_limit, 0));
END;
$function$;

COMMIT;

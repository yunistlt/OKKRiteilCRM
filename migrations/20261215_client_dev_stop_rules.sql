-- ============================================================================
-- Кого не отдавать на звонок развития — ни Ярославу, ни Василисе
-- (владелец 15.12.2026: «поправить сразу правила отбора»).
--
-- В списки на 15.12.2026 попали клиенты с рекламацией, отказавшиеся от работы,
-- покупатели программы и те, чьи заявки менеджеры ведут под другой карточкой;
-- звонить предлагалось по номеру из отменённого заказа. Причины и правки:
--
--   1. Василисе шли все, кого Анна не отдала Ярославу, — вместе с явными
--      отказами и конфликтами. Теперь Анна отдельно отмечает «не звонить»
--      (dev_stop), и такой клиент не идёт никому.
--   2. Заказ в статусе рекламации — не звоним (client_dev_stop_statuses).
--   3. Звоним по последней ПОКУПКЕ, а не по последнему тронутому заказу: тот
--      бывает отменённым, и его контакт мог у нас ничего не покупать. Номер с
--      приклеенным добавочным не берём — наберётся чужой.
--   4. Покупка программы — не покупка оборудования (client_dev_skip_items).
--   5. Обращение за 12 месяцев ищем и по телефону, почте и домену компании:
--      новая заявка часто заводится на другую карточку.
--
-- Новых таблиц нет: одна колонка и три настройки.
-- ============================================================================
BEGIN;

ALTER TABLE public.sales_client_insight ADD COLUMN IF NOT EXISTS dev_stop boolean;
COMMENT ON COLUMN public.sales_client_insight.dev_stop IS
    'Анна: клиенту не звонить — просил не звонить, отказался работать, конфликт или рекламация. Не отдаём ни менеджеру развития, ни Василисе.';

INSERT INTO public.sales_rop_settings (key, value, comment) VALUES
    ('client_dev_stop_statuses', 'reklamac,reklamacia', 'Заказ в таком статусе — клиенту по развитию не звоним (владелец 15.12.2026).'),
    ('client_dev_skip_items', 'цех.?успех|сотрудников включая рабочих|командировочн|программн|лицензи|^доставка$', 'По этим словам в составе узнаём заказ без оборудования — программу или одну доставку: покупкой для развития он не считается.'),
    ('client_dev_public_mail', 'mail.ru,bk.ru,inbox.ru,list.ru,internet.ru,yandex.ru,ya.ru,gmail.com,rambler.ru,icloud.com,hotmail.com,outlook.com,live.com,yahoo.com', 'Общие почтовые домены: по ним компанию не узнать, сверяем адрес целиком.')
ON CONFLICT (key) DO NOTHING;

-- Уже разобранные: отказ виден в записанной причине.
UPDATE public.sales_client_insight
   SET dev_stop = true
 WHERE dev_fit IS FALSE AND dev_stop IS NULL
   AND dev_reason ~* 'рекламац|рекламыц|претензи|конфликт|недовольств|не звонить|не хочет (общаться|звонков)|не хотел, чтобы|не идут на контакт|не планирует работать|судебн|2-3 года нет|не будет (брать|заказывать)|не собираются|заказчик отказался|вернуть деньги';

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
               AND r.muted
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

-- Подготовка списков: вместе с местом в очереди записываем, по какому заказу звонить.
CREATE OR REPLACE FUNCTION public.sales_client_dev_prepare(
    p_day date, p_dev_ids bigint[], p_limit integer,
    p_norepeat_days integer DEFAULT 90, p_touch_days integer DEFAULT 60)
 RETURNS integer LANGUAGE plpgsql VOLATILE
AS $function$
DECLARE n integer;
BEGIN
    UPDATE public.sales_client_insight i
       SET dev_ready_on = p_day, dev_ready_rank = p.ord::int,
           dev_candidate = i.dev_candidate || jsonb_build_object('last_order_id', p.last_order_id, 'last_order_number', p.last_order_number)
      FROM (SELECT r.*, row_number() OVER () AS ord
              FROM public.sales_client_dev_ready(p_dev_ids, p_limit, p_norepeat_days, p_touch_days) r) p
     WHERE i.client_key = p.client_key;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sales_client_dev_bot_prepare(
    p_day date, p_dev_ids bigint[], p_limit integer,
    p_norepeat_days integer DEFAULT 90, p_touch_days integer DEFAULT 60)
 RETURNS integer LANGUAGE plpgsql VOLATILE
AS $function$
DECLARE n integer;
BEGIN
    UPDATE public.sales_client_insight i
       SET dev_bot_on = p_day, dev_bot_rank = p.ord::int,
           dev_candidate = i.dev_candidate || jsonb_build_object('last_order_id', p.last_order_id, 'last_order_number', p.last_order_number)
      FROM (SELECT r.*, row_number() OVER () AS ord
              FROM public.sales_client_dev_ready(p_dev_ids, p_limit, p_norepeat_days, p_touch_days, true) r) p
     WHERE i.client_key = p.client_key;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END;
$function$;

-- Анна отдельно отвечает, можно ли вообще звонить.
UPDATE public.ai_prompts
   SET system_prompt = replace(system_prompt,
        'Ответь строго JSON: {"fit": true или false, ',
        E'Отдельно реши, можно ли клиенту вообще звонить. "stop": true — только если в досье прямо видно: просил не звонить, отказался с нами работать или сказал, что ближайшие годы ничего не нужно; был конфликт, претензия, суд; рекламация не закрыта или была в последний год. Одна покупка, маленькая сумма или давняя отмена — это "stop": false.\n\nОтветь строго JSON: {"stop": true или false, "fit": true или false, ')
 WHERE key = 'anna_client_dev_fit' AND system_prompt NOT LIKE '%"stop"%';

COMMIT;

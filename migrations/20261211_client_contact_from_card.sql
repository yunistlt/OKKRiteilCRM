-- Звонок и письмо прямо из карточки клиента — с привязкой к клиенту, а не к
-- заказу. И итог контакта: дата следующего контакта и комментарий.
--
-- Андрей 11.12.2026: «в плане дня есть развитие клиента, и мы даём менеджеру
-- карточку клиента, но из карточки клиента невозможно позвонить или отправить
-- письмо, только из заказа — менеджер в ловушке». Звонок и письмо по развитию —
-- разговор с компанией, а не по старому заказу, поэтому привязываются к
-- клиенту. «Если менеджер позвонил или написал письмо, поставил дату
-- следующего контакта по клиенту и написал комментарий — пускаем его дальше».
--
-- Всё аддитивно: три новые таблицы, одна колонка и новые версии двух функций.

-- 1. Звонок, набранный из карточки клиента. Ключ — идентификатор звонка
--    ПРОПИСНЫМИ, как в call_order_bindings: Телфин отдаёт его в разном регистре.
CREATE TABLE IF NOT EXISTS public.client_call_bindings (
    call_key    text PRIMARY KEY,
    client_id   bigint NOT NULL,
    manager_id  bigint,
    phone       text,
    bound_by    text,
    bound_at    timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.client_call_bindings IS
    'Звонок, набранный из карточки клиента: привязан к клиенту (clients.id), не к заказу. Ключ — идентификатор звонка ПРОПИСНЫМИ.';
CREATE INDEX IF NOT EXISTS idx_client_call_bindings_client ON public.client_call_bindings (client_id, bound_at DESC);
CREATE INDEX IF NOT EXISTS idx_client_call_bindings_day ON public.client_call_bindings (bound_at);

-- 2. Письмо, отправленное из карточки клиента. Без тега заказа в теме.
CREATE TABLE IF NOT EXISTS public.client_email_sends (
    id               bigserial PRIMARY KEY,
    client_id        bigint NOT NULL,
    to_email         text NOT NULL,
    cc_emails        text[],
    subject          text NOT NULL,
    body_html        text,
    body_text        text,
    message_id       text,
    appended_to_sent boolean NOT NULL DEFAULT false,
    sent_by          text,
    -- Ключ письма от браузера: одно нажатие «Отправить» — одно письмо.
    client_key       text UNIQUE,
    created_at       timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.client_email_sends IS
    'Письма, отправленные из карточки клиента: привязаны к клиенту (clients.id), не к заказу.';
CREATE INDEX IF NOT EXISTS idx_client_email_sends_client ON public.client_email_sends (client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_client_email_sends_day ON public.client_email_sends (created_at);

-- 3. Итог контакта с клиентом: комментарий и дата следующего контакта.
CREATE TABLE IF NOT EXISTS public.client_contact_notes (
    id               bigserial PRIMARY KEY,
    client_id        bigint NOT NULL,
    comment          text NOT NULL CHECK (length(btrim(comment)) > 0),
    next_contact_at  date NOT NULL,
    author           text,
    created_at       timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.client_contact_notes IS
    'Итог контакта с клиентом из его карточки: что сказали и когда связаться снова.';
CREATE INDEX IF NOT EXISTS idx_client_contact_notes_client ON public.client_contact_notes (client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_client_contact_notes_day ON public.client_contact_notes (created_at);

ALTER TABLE public.client_call_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_email_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_contact_notes ENABLE ROW LEVEL SECURITY;

-- 4. Дату следующего контакта, поставленную человеком, ночной пересчёт не
--    трогает, пока она не наступила (закон 01.09.2026: дата в будущем
--    неприкосновенна).
ALTER TABLE public.sales_client_relation
    ADD COLUMN IF NOT EXISTS next_contact_manual boolean NOT NULL DEFAULT false;

-- 5. Пересчёт отношений: контакт из карточки — тоже касание; дата человека
--    переживает пересчёт. Остальное — как в 20261111_client_relations_use_customer_id.
CREATE OR REPLACE FUNCTION public.sales_refresh_client_relations()
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_kupil int;
    v_schitali int;
    v_obratilsia int;
    v_deal_statuses text[];
    v_count int;
BEGIN
    SELECT coalesce(max(value::int), 90) INTO v_kupil FROM public.sales_rop_settings WHERE key = 'cadence_kupil';
    SELECT coalesce(max(value::int), 30) INTO v_schitali FROM public.sales_rop_settings WHERE key = 'cadence_schitali';
    SELECT coalesce(max(value::int), 60) INTO v_obratilsia FROM public.sales_rop_settings WHERE key = 'cadence_obratilsia';

    -- Что считается состоявшейся покупкой — один список на всю систему
    -- (им же считает зарплата). Настройка датированная, берём действующую.
    SELECT coalesce((
        WITH latest AS (
            SELECT sc.value
              FROM public.salary_config sc
             WHERE sc.key = 'deal_statuses'
               AND sc.effective_from <= now()
             ORDER BY sc.effective_from DESC
             LIMIT 1
        )
        SELECT array_agg(elem)
          FROM latest, LATERAL jsonb_array_elements_text(latest.value) AS elem
    ), ARRAY['send-assembling', 'otgruzen', 'complete', 'delivering', 'send-to-delivery', 'reklamac'])
    INTO v_deal_statuses;

    WITH base AS (
        -- Берём всех, отбор «кто реально обращался» — ниже, в per_card: там уже
        -- известно, есть ли у карточки наши заказы. Раньше отбор стоял здесь и
        -- выбрасывал свою карточку без ИНН, даже когда заказы у неё есть.
        SELECT c.id,
               nullif(trim(coalesce(c.inn, '')), '') AS inn,
               coalesce(nullif(trim(coalesce(c.company_name, '')), ''),
                        nullif(trim(concat_ws(' ', c.last_name, c.first_name)), ''),
                        'без названия') AS client_name,
               -- В карточке клиента идентификатор менеджера хранится строкой.
               nullif(regexp_replace(coalesce(c.manager_id::text, ''), '[^0-9]', '', 'g'), '')::bigint AS manager_id,
               coalesce(c.orders_count, 0) AS orders_count,
               coalesce(c.total_summ, 0) AS total_summ,
               c.last_order_at
          FROM public.clients c
    ),
    -- Один клиент — одна строка, даже если карточек в CRM несколько.
    keyed AS (
        SELECT coalesce(b.inn, 'cust:' || b.id::text) AS client_key, b.*
          FROM base b
    ),
    -- Заказы и звонки сворачиваем по владельцу карточки ОДИН раз на всю базу.
    -- Подзапрос на каждого клиента означал полный проход по заказам 13 тысяч
    -- раз и не укладывался в разумное время.
    order_agg AS (
        SELECT o.customer_id::text AS cust_id,
               max(o.updated_at) AS last_order_touch,
               bool_or(ss.is_working IS TRUE) AS has_open_deal,
               -- Сколько заказов этого клиента есть У НАС. Нужно, чтобы знать,
               -- можно ли верить нашему счёту покупок: см. staged ниже.
               count(*)::int AS our_orders,
               -- Последний заказ считаем здесь же: искать его при выдаче плана
               -- значит перебирать заказы на каждого клиента заново.
               (array_agg(o.order_id ORDER BY o.updated_at DESC))[1] AS last_order_id,
               (array_agg(o.number ORDER BY o.updated_at DESC))[1] AS last_order_number,
               -- Сумма ИМЕННО последнего заказа. Был максимум по всем заказам
               -- клиента, и спам-заявка на 0 ₽ показывалась чужой суммой.
               (array_agg(coalesce(o.totalsumm, 0) ORDER BY o.updated_at DESC))[1] AS last_order_amount,
               -- Состоявшиеся покупки: «Передано в производство» и дальше.
               count(*) FILTER (WHERE o.status = ANY (v_deal_statuses))::int AS deal_count,
               coalesce(sum(coalesce(o.totalsumm, 0)) FILTER (WHERE o.status = ANY (v_deal_statuses)), 0) AS deal_summ,
               -- Запасной владелец: кто вёл последний заказ. Нужен там, где в
               -- карточке клиента менеджер не проставлен — таких 1 659.
               (array_agg(o.manager_id ORDER BY o.updated_at DESC) FILTER (WHERE o.manager_id IS NOT NULL))[1] AS last_order_manager
          FROM public.orders o
          LEFT JOIN public.status_settings ss ON ss.code = o.status
         WHERE o.customer_id IS NOT NULL
         GROUP BY 1
    ),
    -- Состоявшиеся разговоры: свои звонки Телфина по хвосту из семи цифр.
    -- Телефон клиента живёт в заказе (в карточке его часто нет вовсе), поэтому
    -- номер разговора сводим с телефонами заказов этого клиента.
    razgovor AS MATERIALIZED (
        SELECT right(CASE WHEN t.direction = 'incoming' THEN t.from_number_normalized
                          ELSE t.to_number_normalized END, 7) AS tail7,
               max(t.started_at) AS last_call
          FROM public.raw_telphin_calls t
         WHERE t.started_at >= now() - interval '400 days'
           AND length(right(CASE WHEN t.direction = 'incoming' THEN t.from_number_normalized
                                 ELSE t.to_number_normalized END, 7)) = 7
           AND public.call_answered(t.raw_payload, t.recording_url)
         GROUP BY 1
    ),
    call_agg AS (
        SELECT z.cust_id, max(r.last_call) AS last_call
          FROM (
            SELECT o.customer_id::text AS cust_id, tail.tail7
              FROM public.orders o
              CROSS JOIN LATERAL unnest(ARRAY[o.phone_tail7, o.additional_phone_tail7]) AS tail(tail7)
             WHERE o.customer_id IS NOT NULL
               AND coalesce(tail.tail7, '') <> ''
          ) z
          JOIN razgovor r ON r.tail7 = z.tail7
         GROUP BY 1
    ),
    -- Звонки и письма, привязанные к самой карточке клиента (набраны или
    -- отправлены из неё). Телефона в заказах для них может не быть вовсе —
    -- номер мог быть только в карточке компании.
    client_contact_agg AS (
        SELECT x.client_id::text AS cust_id, max(x.at) AS last_contact
          FROM (
            SELECT b.client_id, t.started_at AS at
              FROM public.client_call_bindings b
              JOIN public.raw_telphin_calls t ON upper(t.telphin_call_id) = b.call_key
             WHERE public.call_answered(t.raw_payload, t.recording_url)
            UNION ALL
            SELECT e.client_id, e.created_at
              FROM public.client_email_sends e
          ) x
         GROUP BY 1
    ),
    per_card AS (
        SELECT k.*,
               GREATEST(k.last_order_at, oa.last_order_touch, ca.last_call, cc.last_contact) AS card_touch,
               coalesce(oa.has_open_deal, false) AS card_open_deal,
               oa.last_order_id,
               oa.last_order_number,
               oa.last_order_amount,
               oa.last_order_touch,
               coalesce(oa.our_orders, 0) AS our_orders,
               coalesce(oa.deal_count, 0) AS deal_count,
               coalesce(oa.deal_summ, 0) AS deal_summ,
               coalesce(k.manager_id, oa.last_order_manager) AS owner_id
          FROM keyed k
          LEFT JOIN order_agg oa ON oa.cust_id = k.id::text
          LEFT JOIN call_agg ca ON ca.cust_id = k.id::text
          LEFT JOIN client_contact_agg cc ON cc.cust_id = k.id::text
         -- Кто реально обращался: есть ИНН, есть заказы у нас или счётчик из
         -- ритейла. Остальное в базе — следы старых импортов, в плане это мусор.
         WHERE k.inn IS NOT NULL
            OR oa.cust_id IS NOT NULL
            OR k.orders_count > 0
    ),
    grouped AS (
        SELECT p.client_key,
               (array_agg(p.client_name ORDER BY p.total_summ DESC))[1] AS client_name,
               (array_agg(p.inn) FILTER (WHERE p.inn IS NOT NULL))[1] AS inn,
               (array_agg(p.owner_id ORDER BY p.last_order_at DESC NULLS LAST)
                    FILTER (WHERE p.owner_id IS NOT NULL))[1] AS manager_id,
               -- Покупки и выручка — по нашим заказам. Счётчик RetailCRM берём
               -- только там, где наших заказов нет вовсе: он считает все заказы
               -- подряд, включая отменённые, и выданный за покупки превращался
               -- в «Покупал на 21 012 000 ₽» у клиента, который не купил ничего.
               CASE WHEN sum(p.our_orders) > 0 THEN sum(p.deal_count)
                    ELSE sum(p.orders_count) END::int AS orders_count,
               CASE WHEN sum(p.our_orders) > 0 THEN sum(p.deal_summ)
                    ELSE sum(p.total_summ) END AS total_summ,
               max(p.card_touch) AS last_touch_at,
               bool_or(p.card_open_deal) AS has_open_deal,
               (array_agg(p.last_order_id ORDER BY p.last_order_touch DESC NULLS LAST))[1] AS last_order_id,
               (array_agg(p.last_order_number ORDER BY p.last_order_touch DESC NULLS LAST))[1] AS last_order_number,
               coalesce(max(p.last_order_amount), 0) AS last_order_amount
          FROM per_card p
         GROUP BY p.client_key
    ),
    staged AS (
        SELECT g.*,
               CASE
                   WHEN g.total_summ > 0 THEN 'kupil'
                   -- «Считали» — это когда сумма в заказе появилась: человеку
                   -- посчитали и назвали цену. Заявка, закрытая на нуле, —
                   -- обращение, до просчёта там не дошло. Треть заказов в базе
                   -- именно такие, и путать их нельзя: разговор разный.
                   WHEN g.last_order_amount > 0 THEN 'schitali'
                   ELSE 'obratilsia'
               END AS stage
          FROM grouped g
    )
    INSERT INTO public.sales_client_relation AS r
        (client_key, client_name, inn, manager_id, stage, orders_count, total_summ,
         last_touch_at, next_contact_at, has_open_deal, last_order_id, last_order_number,
         last_order_amount, updated_at)
    SELECT s.client_key, s.client_name, s.inn, s.manager_id, s.stage, s.orders_count, s.total_summ,
           s.last_touch_at,
           (coalesce(s.last_touch_at, now()) + make_interval(days => CASE s.stage
                WHEN 'kupil' THEN v_kupil
                WHEN 'schitali' THEN v_schitali
                ELSE v_obratilsia
           END))::date,
           s.has_open_deal,
           s.last_order_id,
           s.last_order_number::text,
           s.last_order_amount,
           now()
      FROM staged s
    ON CONFLICT (client_key) DO UPDATE SET
        client_name = EXCLUDED.client_name,
        inn = EXCLUDED.inn,
        manager_id = EXCLUDED.manager_id,
        stage = EXCLUDED.stage,
        orders_count = EXCLUDED.orders_count,
        total_summ = EXCLUDED.total_summ,
        last_touch_at = EXCLUDED.last_touch_at,
        -- Ритм не сдвигаем, пока касаний не было: дата, назначенная человеком,
        -- переживает пересчёт.
        -- Дату, которую поставил человек по итогу контакта, пересчёт не
        -- трогает, пока она не наступила: сам контакт сдвигает last_touch_at,
        -- и без этой оговорки дата менеджера слетала бы той же ночью.
        next_contact_at = CASE
            WHEN r.next_contact_manual AND r.next_contact_at >= current_date THEN r.next_contact_at
            WHEN r.last_touch_at IS DISTINCT FROM EXCLUDED.last_touch_at THEN EXCLUDED.next_contact_at
            ELSE r.next_contact_at
        END,
        next_contact_manual = (r.next_contact_manual AND r.next_contact_at >= current_date),
        has_open_deal = EXCLUDED.has_open_deal,
        last_order_id = EXCLUDED.last_order_id,
        last_order_number = EXCLUDED.last_order_number,
        last_order_amount = EXCLUDED.last_order_amount,
        updated_at = now();

    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$function$
;

-- 6. Сверка дня: задача развития по клиенту закрывается контактом из карточки.
--    Закрывает: состоявшийся звонок ИЛИ письмо из карточки клиента сегодня
--    + итог (комментарий и дата следующего контакта в будущем) сегодня.
--    Контакт без итога — «звонок/письмо без итога», задачу не закрывает.
--    Задача ключуется заказом (sales_rop_task.order_id), а клиент —
--    client_card_id: так касание по клиенту находит свою задачу, и все, кто
--    читает эту функцию (Мой день, бот-РОП, сводка команды), видят его сразу.
CREATE OR REPLACE FUNCTION public.sales_rop_touches(p_date date)
 RETURNS TABLE(order_id bigint, touch_kind text)
 LANGUAGE sql
 STABLE
AS $function$
    SELECT t.order_id,
           (ARRAY[
               'контакт с клиентом', 'звонок', 'письмо', 'смена статуса', 'правка заказа',
               'комментарий', 'перенос даты', 'звонок клиенту без итога',
               'письмо клиенту без итога', 'перенос даты без причины'
           ])[
               min(
                   CASE t.kind
                       WHEN 'контакт с клиентом' THEN 1
                       WHEN 'звонок' THEN 2
                       WHEN 'письмо' THEN 3
                       WHEN 'смена статуса' THEN 4
                       WHEN 'правка заказа' THEN 5
                       WHEN 'комментарий' THEN 6
                       WHEN 'перенос даты' THEN 7
                       WHEN 'звонок клиенту без итога' THEN 8
                       WHEN 'письмо клиенту без итога' THEN 9
                       ELSE 10
                   END
               )
           ] AS touch_kind
      FROM (
        SELECT h.retailcrm_order_id AS order_id,
               CASE
                   WHEN h.field = 'manager_comment' THEN 'комментарий'
                   WHEN h.field = 'status' THEN 'смена статуса'
                   WHEN h.field = 'custom_data_kontakta' THEN
                       CASE WHEN EXISTS (
                           SELECT 1 FROM public.order_history_log c
                            WHERE c.retailcrm_order_id = h.retailcrm_order_id
                              AND c.field = 'manager_comment'
                              AND c.occurred_at >= p_date::timestamptz
                              AND c.occurred_at < (p_date + 1)::timestamptz
                       ) THEN 'перенос даты' ELSE 'перенос даты без причины' END
                   ELSE 'правка заказа'
               END AS kind
          FROM public.order_history_log h
         WHERE h.occurred_at >= p_date::timestamptz
           AND h.occurred_at < (p_date + 1)::timestamptz
           -- Правка робота — не работа менеджера.
           AND h.user_data->>'bot' IS NULL
        UNION ALL
        SELECT e.order_id, 'письмо'
          FROM public.order_email_sends e
         WHERE e.created_at >= p_date::timestamptz AND e.created_at < (p_date + 1)::timestamptz
           AND e.order_id IS NOT NULL
        UNION ALL
        -- Звонок засчитываем только как состоявшийся разговор.
        SELECT l.order_id, 'звонок'
          FROM public.call_order_links_for_day(p_date) l
         WHERE l.answered
        UNION ALL
        -- Контакт из карточки клиента — по задачам дня с этим клиентом.
        SELECT k.order_id,
               CASE
                   WHEN k.has_note THEN 'контакт с клиентом'
                   WHEN k.has_call THEN 'звонок клиенту без итога'
                   ELSE 'письмо клиенту без итога'
               END
          FROM (
            SELECT tk.order_id,
                   EXISTS (
                       SELECT 1
                         FROM public.client_call_bindings b
                         JOIN public.raw_telphin_calls c ON upper(c.telphin_call_id) = b.call_key
                        WHERE b.client_id = tk.client_card_id
                          AND b.bound_at >= p_date::timestamptz
                          AND b.bound_at < (p_date + 1)::timestamptz
                          AND public.call_answered(c.raw_payload, c.recording_url)
                   ) AS has_call,
                   EXISTS (
                       SELECT 1 FROM public.client_email_sends e
                        WHERE e.client_id = tk.client_card_id
                          AND e.created_at >= p_date::timestamptz
                          AND e.created_at < (p_date + 1)::timestamptz
                   ) AS has_mail,
                   EXISTS (
                       SELECT 1 FROM public.client_contact_notes n
                        WHERE n.client_id = tk.client_card_id
                          AND n.created_at >= p_date::timestamptz
                          AND n.created_at < (p_date + 1)::timestamptz
                          AND n.next_contact_at > p_date
                   ) AS has_note
              FROM public.sales_rop_task tk
             WHERE tk.plan_date = p_date
               AND tk.client_card_id IS NOT NULL
          ) k
         WHERE k.has_call OR k.has_mail
      ) t
     GROUP BY t.order_id;
$function$;

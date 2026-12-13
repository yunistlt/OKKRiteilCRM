-- ============================================================================
-- Клиенты развития: отбор, перезакрепление на менеджера развития, учёт
-- «разбуженных» клиентов (ТЗ владельца 13.12.2026, п. 4–6).
--
--   * client_dev_pool(...) — экран отбора: давность последней покупки, число и
--     сумма покупок, выручка компании и «жива», товарные категории;
--   * client_dev_assign(...) — массовое перезакрепление выбранных клиентов на
--     менеджера развития: меняется менеджер карточки клиента (из неё строится
--     sales_client_relation), история заказов не трогается, каждая передача —
--     строка в client_dev_assignments (у кого забрали, кто, когда);
--   * client_dev_handoffs — «передать в работу»: разбуженный клиент и его
--     сделка, с отметкой, кто разбудил.
--
-- Покупка — заказ в статусах «состоявшейся сделки» (salary_config.deal_statuses,
-- тот же список, что у зарплаты и снимка отношений).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.client_dev_assignments (
    id               BIGSERIAL PRIMARY KEY,
    batch_id         UUID        NOT NULL,
    client_key       TEXT        NOT NULL,
    client_name      TEXT,
    from_manager_id  BIGINT,
    to_manager_id    BIGINT      NOT NULL,
    -- Сумма покупок и последняя покупка на момент передачи — база для отчёта.
    total_summ       NUMERIC,
    last_purchase_at TIMESTAMPTZ,
    assigned_by      JSONB,
    assigned_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_dev_assignments_key_idx ON public.client_dev_assignments (client_key, assigned_at DESC);
CREATE INDEX IF NOT EXISTS client_dev_assignments_to_idx ON public.client_dev_assignments (to_manager_id, assigned_at DESC);
COMMENT ON TABLE public.client_dev_assignments IS
    'Передача клиентов менеджеру по развитию клиентов: кого, у кого забрали, кто передал и когда. История заказов не меняется.';

CREATE TABLE IF NOT EXISTS public.client_dev_handoffs (
    id               BIGSERIAL PRIMARY KEY,
    client_key       TEXT        NOT NULL,
    client_id        BIGINT,
    order_id         BIGINT,
    -- Кто разбудил клиента (менеджер развития) и кому отдал сделку.
    woken_by         BIGINT      NOT NULL,
    to_manager_id    BIGINT      NOT NULL,
    note             TEXT,
    created_by       JSONB,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_dev_handoffs_key_idx ON public.client_dev_handoffs (client_key);
CREATE INDEX IF NOT EXISTS client_dev_handoffs_woken_idx ON public.client_dev_handoffs (woken_by, created_at DESC);
COMMENT ON TABLE public.client_dev_handoffs IS
    'Разбуженный клиент развития передан в работу менеджеру ОП: кто разбудил, кому отдали, по какой сделке.';

-- Ключ клиента = как в снимке отношений: ИНН либо «cust:<id карточки>».
CREATE OR REPLACE FUNCTION public.client_dev_card_keys()
 RETURNS TABLE(client_key text, card_id bigint, manager_id bigint)
 LANGUAGE sql
 STABLE
AS $function$
    SELECT coalesce(nullif(trim(coalesce(c.inn, '')), ''), 'cust:' || c.id::text),
           c.id,
           nullif(regexp_replace(coalesce(c.manager_id::text, ''), '[^0-9]', '', 'g'), '')::bigint
      FROM public.clients c;
$function$;

CREATE OR REPLACE FUNCTION public.client_dev_pool(
    p_min_months     integer DEFAULT 12,
    p_max_months     integer DEFAULT NULL,
    p_min_purchases  integer DEFAULT 1,
    p_min_total      numeric DEFAULT 0,
    p_min_revenue    numeric DEFAULT NULL,
    p_alive_only     boolean DEFAULT true,
    p_categories     text[]  DEFAULT NULL,
    p_manager_ids    bigint[] DEFAULT NULL,
    p_silent_months  integer DEFAULT 12
)
 RETURNS TABLE(client_key text, client_name text, inn text, manager_id bigint,
               orders_count integer, total_summ numeric, last_purchase_at timestamptz,
               months_silent integer, last_request_at timestamptz, revenue numeric,
               company_alive boolean, categories text[], cards integer)
 LANGUAGE sql
 STABLE
AS $function$
    WITH deal AS (
        SELECT coalesce((
            SELECT array_agg(elem)
              FROM (SELECT sc.value FROM public.salary_config sc
                     WHERE sc.key = 'deal_statuses' AND sc.effective_from <= now()
                     ORDER BY sc.effective_from DESC LIMIT 1) latest,
                   LATERAL jsonb_array_elements_text(latest.value) AS elem
        ), ARRAY['send-assembling', 'otgruzen', 'complete', 'delivering', 'send-to-delivery', 'reklamac']) AS codes
    ),
    keys AS (SELECT * FROM public.client_dev_card_keys()),
    -- Последняя покупка и последнее обращение (любой заказ) по всем карточкам
    -- клиента. Обращение — дата создания заказа: last_touch_at снимка
    -- отношений сдвигают и правки старых заказов, молчащих по нему не найти.
    last_buy AS (
        SELECT k.client_key,
               max(o.created_at) FILTER (WHERE o.status = ANY (deal.codes)) AS last_purchase_at,
               max(o.created_at) AS last_request_at,
               count(DISTINCT k.card_id)::int AS cards
          FROM keys k
          JOIN public.orders o ON o.customer_id = k.card_id
          CROSS JOIN deal
         GROUP BY k.client_key
        HAVING max(o.created_at) FILTER (WHERE o.status = ANY (deal.codes)) IS NOT NULL
    )
    SELECT r.client_key, r.client_name, r.inn, r.manager_id, r.orders_count, r.total_summ,
           b.last_purchase_at,
           (EXTRACT(YEAR FROM age(now(), b.last_purchase_at)) * 12
             + EXTRACT(MONTH FROM age(now(), b.last_purchase_at)))::int,
           b.last_request_at, r.revenue, r.company_alive,
           coalesce(pf.own_categories, ARRAY[]::text[]),
           b.cards
      FROM public.sales_client_relation r
      JOIN last_buy b ON b.client_key = r.client_key
      LEFT JOIN LATERAL (
            SELECT x.own_categories FROM public.sales_client_profile_mv x
             WHERE x.client_key IN (r.client_key, replace(r.client_key, 'cust:', 'cid:'), r.inn)
             LIMIT 1
      ) pf ON true
     WHERE r.stage = 'kupil'
       AND NOT r.muted
       AND NOT r.has_open_deal
       -- «Молчат»: ни покупок, ни обращений (новых заказов) за p_silent_months.
       AND b.last_request_at < now() - make_interval(months => p_silent_months)
       AND b.last_purchase_at < now() - make_interval(months => p_min_months)
       AND (p_max_months IS NULL OR b.last_purchase_at >= now() - make_interval(months => p_max_months))
       AND r.orders_count >= p_min_purchases
       AND r.total_summ >= coalesce(p_min_total, 0)
       AND (p_min_revenue IS NULL OR r.revenue >= p_min_revenue)
       AND (NOT p_alive_only OR coalesce(r.company_alive, true))
       AND (p_categories IS NULL OR cardinality(p_categories) = 0
            OR coalesce(pf.own_categories, ARRAY[]::text[]) && p_categories)
       AND (p_manager_ids IS NULL OR cardinality(p_manager_ids) = 0 OR r.manager_id = ANY (p_manager_ids))
     ORDER BY r.total_summ DESC NULLS LAST;
$function$;

-- Перезакрепление: меняет менеджера всех карточек клиента и снимка отношений,
-- пишет историю карточки и журнал передачи. Заказы не трогает.
CREATE OR REPLACE FUNCTION public.client_dev_assign(p_keys text[], p_to bigint, p_actor jsonb)
 RETURNS TABLE(client_key text, from_manager_id bigint, cards integer)
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_batch uuid := gen_random_uuid();
    v_to_name text;
BEGIN
    SELECT coalesce(nullif(trim(concat_ws(' ', m.last_name, m.first_name)), ''), 'Менеджер ' || m.id)
      INTO v_to_name
      FROM public.managers m WHERE m.id = p_to AND m.active IS DISTINCT FROM false;
    IF v_to_name IS NULL THEN
        RAISE EXCEPTION 'Менеджер % не найден или не работает', p_to;
    END IF;

    RETURN QUERY
    WITH sel AS (
        SELECT k.client_key, k.card_id, k.manager_id
          FROM public.client_dev_card_keys() k
         WHERE k.client_key = ANY (p_keys)
    ),
    hist AS (
        INSERT INTO public.client_history_log (client_id, field, old_value, new_value, actor)
        SELECT s.card_id, 'Менеджер клиента',
               coalesce((SELECT nullif(trim(concat_ws(' ', m.last_name, m.first_name)), '')
                           FROM public.managers m WHERE m.id = s.manager_id), 'не закреплён'),
               v_to_name || ' (передан в развитие клиентов)',
               p_actor
          FROM sel s
         WHERE s.manager_id IS DISTINCT FROM p_to
        RETURNING client_id
    ),
    upd AS (
        UPDATE public.clients c
           SET manager_id = p_to::text, updated_at = now()
          FROM sel s
         WHERE c.id = s.card_id
           AND s.manager_id IS DISTINCT FROM p_to
        RETURNING c.id
    ),
    rel AS (
        SELECT r.client_key, r.client_name, r.manager_id, r.total_summ
          FROM public.sales_client_relation r
         WHERE r.client_key = ANY (p_keys)
           AND r.manager_id IS DISTINCT FROM p_to
    ),
    log AS (
        INSERT INTO public.client_dev_assignments
            (batch_id, client_key, client_name, from_manager_id, to_manager_id, total_summ, assigned_by)
        SELECT v_batch, rel.client_key, rel.client_name, rel.manager_id, p_to, rel.total_summ, p_actor
          FROM rel
        RETURNING client_dev_assignments.client_key, client_dev_assignments.from_manager_id
    ),
    rel_upd AS (
        UPDATE public.sales_client_relation r
           SET manager_id = p_to, updated_at = now()
         WHERE r.client_key = ANY (p_keys)
           AND r.manager_id IS DISTINCT FROM p_to
        RETURNING r.client_key
    )
    SELECT l.client_key, l.from_manager_id,
           (SELECT count(*)::int FROM sel s WHERE s.client_key = l.client_key)
      FROM log l
     WHERE (SELECT count(*) FROM hist) >= 0
       AND (SELECT count(*) FROM upd) >= 0
       AND (SELECT count(*) FROM rel_upd) >= 0;
END;
$function$;

-- ============================================================================
-- Менеджер развития: кто клиент — с учётом ИНН из заказов карточки.
--
-- Случай владельца 13.12.2026: «ГК Стиль Комплект» берёт постоянно (последний
-- заказ 10.11.2026, карточка 11116 с ИНН), а в отбор попал дважды — карточками
-- 14919 и 32633 без ИНН. Шесть карточек одной компании, ИНН записан только в
-- одной; отбор считал каждую карточку без ИНН отдельным молчащим клиентом.
--
-- Теперь клиент карточки: группа компаний → ИНН карточки → самый частый ИНН
-- её заказов → сама карточка (правило то же, что у зарплаты). Карточки одного ИНН — один клиент; молчит
-- он, только если молчат все его карточки.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.client_dev_group_keys()
 RETURNS TABLE(group_key text, client_key text, card_id bigint, group_id bigint)
 LANGUAGE sql
 STABLE
AS $function$
    WITH keys AS (SELECT * FROM public.client_dev_card_keys()),
    -- ИНН из заказов карточки: самый частый корректный ИНН контрагента.
    card_inn AS (
        SELECT x.customer_id AS card_id, mode() WITHIN GROUP (ORDER BY x.inn) AS inn
          FROM (SELECT o.customer_id, regexp_replace(o.contragent->>'INN', '\D', '', 'g') AS inn
                  FROM public.orders o
                 WHERE o.customer_id IS NOT NULL AND o.contragent->>'INN' IS NOT NULL) x
         WHERE x.inn ~ '^[0-9]{10,12}$'
           AND x.inn NOT IN (SELECT le.inn FROM public.legal_entities le WHERE le.inn IS NOT NULL)
         GROUP BY x.customer_id
    ),
    -- Ключ карточки: ИНН карточки → ИНН её заказов → сама карточка.
    key0 AS (
        SELECT k.client_key, k.card_id,
               CASE WHEN k.client_key NOT LIKE 'cust:%' THEN 'inn:' || k.client_key
                    WHEN ci.inn IS NOT NULL THEN 'inn:' || ci.inn
                    ELSE k.client_key END AS base_key
          FROM keys k
          LEFT JOIN card_inn ci ON ci.card_id = k.card_id
    ),
    -- Группа компаний владеет ключами своих карточек.
    key_grp AS (
        SELECT k.base_key, min(m.group_id) AS group_id
          FROM key0 k
          JOIN public.company_group_members m ON m.client_id = k.card_id
         GROUP BY k.base_key
    )
    SELECT coalesce('grp:' || g.group_id::text, k.base_key), k.client_key, k.card_id, g.group_id
      FROM key0 k
      LEFT JOIN key_grp g USING (base_key);
$function$;

CREATE OR REPLACE FUNCTION public.sales_client_dev_pick(
    p_dev_ids        bigint[],
    p_limit          integer,
    p_norepeat_days  integer DEFAULT 90
)
 RETURNS TABLE(group_key text, client_key text, client_name text, client_manager_id bigint,
               sphere_name text, orders_count integer, total_summ numeric, days_since integer,
               own_categories text[], suggest_categories text[],
               last_order_id bigint, last_order_number text, card_ids bigint[],
               entities integer, entity_names text[])
 LANGUAGE sql
 STABLE
AS $function$
    WITH pool0 AS (
        SELECT * FROM public.client_dev_pool(12, NULL, 1, 0, NULL, true, NULL, NULL, 12)
    ),
    allk AS (SELECT * FROM public.client_dev_group_keys()),
    -- Только группы клиентов, прошедших отбор: остальное считать незачем.
    pool AS (
        SELECT p.*, coalesce(k.group_key, p.client_key) AS group_key,
               row_number() OVER (PARTITION BY coalesce(k.group_key, p.client_key)
                                  ORDER BY p.total_summ DESC NULLS LAST) AS rn
          FROM pool0 p
          LEFT JOIN (SELECT DISTINCT ON (client_key) client_key, group_key FROM allk ORDER BY client_key, group_key) k ON k.client_key = p.client_key
    ),
    gk AS (
        SELECT a.* FROM allk a WHERE a.group_key IN (SELECT group_key FROM pool WHERE rn = 1)
    ),
    grp_cards AS (
        SELECT gk.group_key, array_agg(DISTINCT gk.card_id) AS card_ids
          FROM gk GROUP BY gk.group_key
    ),
    -- Последнее обращение любого юрлица группы (любой заказ).
    grp_last AS (
        SELECT gk.group_key, max(o.created_at) AS last_request_at
          FROM gk JOIN public.orders o ON o.customer_id = gk.card_id
         GROUP BY gk.group_key
    ),
    grp_rel AS (
        SELECT g.group_key,
               bool_or(r.has_open_deal) AS open_deal,
               bool_or(r.muted) AS muted,
               (sum(r.orders_count) FILTER (WHERE r.stage = 'kupil'))::int AS orders_count,
               sum(r.total_summ) FILTER (WHERE r.stage = 'kupil') AS total_summ,
               (count(DISTINCT r.client_key) FILTER (WHERE r.stage = 'kupil'))::int AS entities,
               array_agg(DISTINCT r.client_name) FILTER (WHERE r.stage = 'kupil') AS entity_names
          FROM (SELECT DISTINCT group_key, client_key FROM gk) g
          JOIN public.sales_client_relation r ON r.client_key = g.client_key
         GROUP BY g.group_key
    ),
    given AS (
        SELECT coalesce(array_agg(DISTINCT t.client_card_id::bigint), ARRAY[]::bigint[]) AS cards
          FROM public.sales_rop_task t
         WHERE t.manager_id = ANY (p_dev_ids)
           AND t.reason_code = 'development'
           AND t.client_card_id IS NOT NULL
           AND t.plan_date >= current_date - p_norepeat_days
    )
    SELECT p.group_key,
           p.client_key,
           coalesce(cg.name, p.client_name),
           p.manager_id,
           coalesce(d.item_name, c.sphere_code, 'сфера не указана')::text,
           coalesce(gr.orders_count, p.orders_count),
           coalesce(gr.total_summ, p.total_summ),
           EXTRACT(DAY FROM now() - p.last_purchase_at)::int,
           coalesce(c.own_categories, p.categories, ARRAY[]::text[]),
           coalesce((SELECT array_agg(s.category ORDER BY s.clients DESC)
                       FROM (SELECT sc.category, sc.clients
                               FROM public.sales_sphere_category_mv sc
                              WHERE c.client_key IS NOT NULL
                                AND sc.sphere_code IS NOT DISTINCT FROM c.sphere_code
                                AND NOT (sc.category = ANY (coalesce(c.own_categories, ARRAY[]::text[])))
                                AND sc.category NOT IN ('Прочее', 'Доставка')
                              ORDER BY sc.clients DESC
                              LIMIT 3) s), ARRAY[]::text[]),
           r.last_order_id,
           r.last_order_number,
           gc.card_ids,
           coalesce(gr.entities, 1),
           coalesce(gr.entity_names, ARRAY[p.client_name])
      FROM pool p
      JOIN grp_rel gr ON gr.group_key = p.group_key
      JOIN grp_last gl ON gl.group_key = p.group_key
      JOIN grp_cards gc ON gc.group_key = p.group_key
      CROSS JOIN given
      JOIN public.sales_client_relation r ON r.client_key = p.client_key
      LEFT JOIN public.company_groups cg ON p.group_key = 'grp:' || cg.id::text
      LEFT JOIN LATERAL (
            SELECT x.client_key, x.sphere_code, x.own_categories
              FROM public.sales_client_profile_mv x
             WHERE x.client_key IN (p.client_key, replace(p.client_key, 'cust:', 'cid:'), r.inn)
             LIMIT 1
      ) c ON true
      LEFT JOIN public.retailcrm_dictionaries d
             ON d.dictionary_code = 'sfera_deiatelnosti' AND d.item_code = c.sphere_code
      LEFT JOIN public.orders o ON o.order_id = r.last_order_id
     WHERE p.rn = 1
       AND NOT coalesce(gr.open_deal, false)
       AND NOT coalesce(gr.muted, false)
       AND gl.last_request_at < now() - interval '12 months'
       AND r.last_order_id IS NOT NULL
       AND (o.data_kontakta IS NULL OR o.data_kontakta <= current_date)
       AND NOT (gc.card_ids && given.cards)
     ORDER BY (coalesce(gr.orders_count, p.orders_count) >= 2) DESC,
              coalesce(gr.total_summ, p.total_summ) DESC NULLS LAST
     LIMIT greatest(p_limit, 0);
$function$;

CREATE OR REPLACE FUNCTION public.sales_client_dev_busy_cards(
    p_dev_ids  bigint[],
    p_days     integer DEFAULT 90
)
 RETURNS bigint[]
 LANGUAGE sql
 STABLE
AS $function$
    WITH gk AS (SELECT * FROM public.client_dev_group_keys()),
    given AS (
        SELECT DISTINCT t.client_card_id::bigint AS card_id
          FROM public.sales_rop_task t
         WHERE t.manager_id = ANY (p_dev_ids)
           AND t.reason_code = 'development'
           AND t.client_card_id IS NOT NULL
           AND t.plan_date >= current_date - p_days
    ),
    groups AS (
        SELECT DISTINCT gk.group_key FROM gk JOIN given g ON g.card_id = gk.card_id
    )
    SELECT coalesce(array_agg(DISTINCT gk.card_id), ARRAY[]::bigint[])
      FROM gk JOIN groups USING (group_key);
$function$;

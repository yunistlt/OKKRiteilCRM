-- ============================================================================
-- Менеджер развития: клиент = группа компаний, а не одно юрлицо.
--
-- Владелец 13.12.2026: клиент может состоять из группы разных юрлиц.
-- Правило то же, что у зарплаты (salary_order_client, 20261102):
--   1) группа компаний (company_groups), если карточка в ней состоит —
--      группа владеет КЛЮЧАМИ своих карточек (ИНН), а не только карточками;
--   2) иначе ИНН — склейка карточек одного юрлица;
--   3) иначе карточка.
--
-- Что это меняет в отборе:
--   • одна задача на группу, а не на каждое юрлицо;
--   • «молчит» — если больше года не покупало и не обращалось НИ ОДНО юрлицо
--     группы; открытая сделка или «не беспокоить» у любого юрлица снимает
--     всю группу;
--   • покупки и сумма — по всей группе;
--   • «уже ведёт менеджер развития» — по всем карточкам группы.
--
-- Возвращаемые колонки меняются, поэтому функция пересоздаётся. Её вызывает
-- только код ветки claude/moy-den-yaroslav-tomorrow-d5c491 (ещё не на проде).
-- ============================================================================

DROP FUNCTION IF EXISTS public.sales_client_dev_pick(bigint[], integer, integer);

-- Ключ клиента для развития: группа → ИНН → карточка.
CREATE OR REPLACE FUNCTION public.client_dev_group_keys()
 RETURNS TABLE(group_key text, client_key text, card_id bigint, group_id bigint)
 LANGUAGE sql
 STABLE
AS $function$
    WITH keys AS (SELECT * FROM public.client_dev_card_keys()),
    key_grp AS (
        SELECT k.client_key, min(m.group_id) AS group_id
          FROM keys k
          JOIN public.company_group_members m ON m.client_id = k.card_id
         GROUP BY k.client_key
    )
    SELECT coalesce('grp:' || g.group_id::text, k.client_key), k.client_key, k.card_id, g.group_id
      FROM keys k
      LEFT JOIN key_grp g USING (client_key);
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
          LEFT JOIN (SELECT DISTINCT client_key, group_key FROM allk) k ON k.client_key = p.client_key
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

-- Карточки клиентов, которых сейчас ведёт менеджер развития, — со всеми
-- карточками их группы (группа → ИНН → карточка).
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

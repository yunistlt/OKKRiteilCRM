-- ============================================================================
-- Менеджер развития работает по покупателям ВСЕЙ компании, а не по своим.
--
-- Решение владельца 13.12.2026:
--   • клиент остаётся закреплённым за своим менеджером (Лена, Ира, Женя) —
--     менеджера клиента не меняем; менеджер развития только звонит, найденную
--     заявку передаёт закреплённому менеджеру;
--   • норма — не менее 100 контактов в день (client_dev_tasks_per_day);
--   • клиента, которого ведёт менеджер развития, остальные по развитию не
--     трогают — чтобы клиенту не звонили двое.
--
-- Отбор: покупал, молчит больше года (ни покупок, ни обращений), без живой
-- сделки, не «не беспокоить», компания жива (те же условия, что у экрана
-- отбора, client_dev_pool). Дату контакта, поставленную менеджером на будущее,
-- не перебиваем. Повторно клиент приходит не раньше чем через p_norepeat_days.
-- Порядок: сначала 2+ покупки, внутри — по сумме покупок.
--
-- Старая sales_client_dev_candidates не тронута: её вызывает код, который
-- сейчас на проде, до вечерней выкатки.
-- Новых таблиц нет: «уже выдавали» — по sales_rop_task.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.sales_client_dev_pick(
    p_dev_ids        bigint[],
    p_limit          integer,
    p_norepeat_days  integer DEFAULT 90
)
 RETURNS TABLE(client_key text, client_name text, client_manager_id bigint, sphere_name text,
               orders_count integer, total_summ numeric, days_since integer,
               own_categories text[], suggest_categories text[],
               last_order_id bigint, last_order_number text, card_ids bigint[])
 LANGUAGE sql
 STABLE
AS $function$
    WITH pool AS (
        SELECT * FROM public.client_dev_pool(12, NULL, 1, 0, NULL, true, NULL, NULL, 12)
    ),
    cards AS (
        SELECT k.client_key, array_agg(k.card_id) AS card_ids
          FROM public.client_dev_card_keys() k
         WHERE k.client_key IN (SELECT client_key FROM pool)
         GROUP BY k.client_key
    ),
    given AS (
        SELECT DISTINCT t.client_card_id::bigint AS card_id
          FROM public.sales_rop_task t
         WHERE t.manager_id = ANY (p_dev_ids)
           AND t.reason_code = 'development'
           AND t.client_card_id IS NOT NULL
           AND t.plan_date >= current_date - p_norepeat_days
    )
    SELECT p.client_key,
           p.client_name,
           p.manager_id,
           coalesce(d.item_name, c.sphere_code, 'сфера не указана')::text,
           p.orders_count,
           p.total_summ,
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
           coalesce(cd.card_ids, ARRAY[]::bigint[])
      FROM pool p
      JOIN public.sales_client_relation r ON r.client_key = p.client_key
      LEFT JOIN cards cd ON cd.client_key = p.client_key
      LEFT JOIN LATERAL (
            SELECT x.client_key, x.sphere_code, x.own_categories
              FROM public.sales_client_profile_mv x
             WHERE x.client_key IN (p.client_key, replace(p.client_key, 'cust:', 'cid:'), r.inn)
             LIMIT 1
      ) c ON true
      LEFT JOIN public.retailcrm_dictionaries d
             ON d.dictionary_code = 'sfera_deiatelnosti' AND d.item_code = c.sphere_code
      LEFT JOIN public.orders o ON o.order_id = r.last_order_id
     WHERE r.last_order_id IS NOT NULL
       AND (o.data_kontakta IS NULL OR o.data_kontakta <= current_date)
       AND NOT (coalesce(cd.card_ids, ARRAY[]::bigint[]) && coalesce((SELECT array_agg(card_id) FROM given), ARRAY[]::bigint[]))
     ORDER BY (p.orders_count >= 2) DESC, p.total_summ DESC NULLS LAST
     LIMIT greatest(p_limit, 0);
$function$;

-- Карточки клиентов, которых сейчас ведёт менеджер развития (выдавали за
-- p_days дней), со всеми карточками-дублями того же клиента (ИНН): у других
-- менеджеров развитие по ним из плана убирается. Одним массивом: строк бывает
-- больше лимита ответа PostgREST (1000).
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
    keys AS (
        SELECT DISTINCT k.client_key
          FROM public.client_dev_card_keys() k
          JOIN given g ON g.card_id = k.card_id
    )
    SELECT coalesce(array_agg(DISTINCT k.card_id), ARRAY[]::bigint[])
      FROM public.client_dev_card_keys() k
      JOIN keys USING (client_key);
$function$;

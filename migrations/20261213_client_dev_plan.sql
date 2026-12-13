-- ============================================================================
-- «Мой день» менеджера по развитию клиентов (роль client_dev).
--
-- Решение владельца 13.12.2026: у такого менеджера в плане только «Развитие
-- клиента» — по клиентам, закреплённым за ним (sales_client_relation.manager_id,
-- он же менеджер карточки клиента). Текущие заявки, счета, «добить по оплате»
-- ему не ставятся. В задаче — что клиент покупал, что предложить из соседних
-- категорий и вопрос «что ещё вам изготовить».
--
-- Норма дня — своя, не общая: client_dev_tasks_per_day.
-- ============================================================================

INSERT INTO public.sales_rop_settings (key, value, comment) VALUES
    ('client_dev_tasks_per_day', '15',
     'Менеджер по развитию клиентов: сколько клиентов развития ставить в план на день, шт.')
ON CONFLICT (key) DO NOTHING;

-- Кандидаты на развитие у менеджеров развития: свои закреплённые клиенты,
-- которые покупали, сейчас без живой сделки, не отключены, компания жива и
-- срок следующего контакта наступил. Что берёт и что берут похожие — из тех же
-- витрин, что и общее «Развитие клиента» (sales_dev_candidates).
--
-- Ключ клиента пишется по-разному: в снимке отношений ИНН либо «cust:<id>» по
-- карточке, в профиле покупок — ИНН либо «cid:<id>» из заказа. Ищем профиль
-- по обоим написаниям и по ИНН, иначе — через заказы карточек клиента.
-- Профиль покупок охватывает 36 месяцев: у клиентов, молчащих дольше, категорий
-- нет — задача тогда просит посмотреть прошлые заказы в карточке.
CREATE OR REPLACE FUNCTION public.sales_client_dev_candidates(p_manager_ids bigint[])
 RETURNS TABLE(client_key text, client_name text, manager_id bigint, sphere_name text,
               orders_count integer, total_summ numeric, days_since integer,
               own_categories text[], suggest_categories text[],
               last_order_id bigint, last_order_number text, revenue numeric)
 LANGUAGE sql
 STABLE
AS $function$
    SELECT r.client_key,
           r.client_name,
           r.manager_id,
           coalesce(d.item_name, c.sphere_code, 'сфера не указана')::text,
           r.orders_count,
           r.total_summ,
           EXTRACT(DAY FROM now() - coalesce(c.last_order_at, r.last_touch_at))::int,
           coalesce(c.own_categories, ARRAY[]::text[]),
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
           r.revenue
      FROM public.sales_client_relation r
      LEFT JOIN LATERAL (
            SELECT coalesce(
                (SELECT x.client_key FROM public.sales_client_profile_mv x
                  WHERE x.client_key IN (r.client_key, replace(r.client_key, 'cust:', 'cid:'), r.inn)
                  LIMIT 1),
                (SELECT p.client_key
                   FROM public.orders o2
                   JOIN public.sales_client_purchases_mv p ON p.order_id = o2.order_id
                  WHERE o2.customer_id IN (
                            SELECT cl.id FROM public.clients cl
                             WHERE ('cust:' || cl.id::text) = r.client_key
                                OR (r.inn IS NOT NULL AND cl.inn = r.inn))
                  LIMIT 1)
            ) AS client_key
      ) pk ON true
      LEFT JOIN public.sales_client_profile_mv c ON c.client_key = pk.client_key
      LEFT JOIN public.retailcrm_dictionaries d
             ON d.dictionary_code = 'sfera_deiatelnosti' AND d.item_code = c.sphere_code
      LEFT JOIN public.orders o ON o.order_id = r.last_order_id
     WHERE r.manager_id = ANY (p_manager_ids)
       AND r.stage = 'kupil'
       AND NOT r.muted
       AND NOT r.has_open_deal
       AND coalesce(r.company_alive, true)
       AND r.next_contact_at <= current_date
       AND (o.data_kontakta IS NULL OR o.data_kontakta <= current_date)
     ORDER BY r.total_summ DESC NULLS LAST;
$function$;

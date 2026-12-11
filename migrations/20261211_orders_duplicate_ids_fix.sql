-- ============================================================================
-- Фильтр «Только возможные дубли» в списке заказов всегда показывал пустоту.
--
-- Причина: закрытые статусы брались только по `external_code`, а у своих
-- статусов (после отвязки от RetailCRM) он пустой. В списке закрытых
-- оказывался NULL, и `status NOT IN (…, NULL)` не пропускал ни одного заказа.
-- Найдено 11.12.2026 при разборе поиска дублей.
--
-- Теперь сверяем по обоим кодам статуса (`code` и `external_code`) и без NULL.
-- Окно — 30 дней вместо 14 (решение владельца 11.12.2026: «14 дней мало»).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.orders_duplicate_ids(
    p_window_days int DEFAULT 30,
    p_depth_days  int DEFAULT 90
)
 RETURNS TABLE(order_id bigint)
 LANGUAGE sql
 STABLE
AS $function$
    WITH closed AS (
        SELECT k
          FROM public.crm_statuses s
          JOIN public.crm_status_groups g ON g.id = s.group_id
          CROSS JOIN LATERAL (VALUES (s.code), (s.external_code)) v(k)
         WHERE g.name IN ('Отменен', 'Выполнен')
           AND COALESCE(k, '') <> ''
    ),
    open_orders AS (
        SELECT o.order_id,
               o.raw_payload->'customer'->>'id' AS client_id,
               o.created_at
          FROM public.orders o
         WHERE o.crm_deleted_at IS NULL
           AND o.raw_payload->'customer'->>'id' IS NOT NULL
           AND NOT COALESCE(o.status IN (SELECT k FROM closed), false)
    )
    SELECT DISTINCT a.order_id
      FROM open_orders a
      JOIN open_orders b
        ON b.client_id = a.client_id
       AND b.order_id <> a.order_id
       AND abs(extract(epoch FROM (b.created_at - a.created_at))) <= p_window_days * 86400
     WHERE a.created_at > now() - make_interval(days => p_depth_days);
$function$;

COMMENT ON FUNCTION public.orders_duplicate_ids(int, int) IS
    'Возможные дубли: незакрытые заказы одного клиента в окне 30 дней. Закрытые статусы — по обоим кодам (исправлено 11.12.2026).';

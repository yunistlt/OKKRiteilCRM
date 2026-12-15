-- ============================================================================
-- Список клиентов менеджеру развития готовится заранее, до утреннего плана.
--
-- 15.12.2026 в 08:00 МСК sales_client_dev_ready снова оборвалась по лимиту 8 с:
-- на данных в памяти она идёт 0,1 с, но утром читает всё с диска. Теперь фон
-- (cron/client-dev-prepare, 06:00–06:50 МСК, с повторами) отмечает клиентов на
-- день, а план в 08:00 читает отметки.
--
-- Новых таблиц нет: две колонки в разборах Анны. Правила отбора не меняются —
-- их по-прежнему держит sales_client_dev_ready.
-- ============================================================================

ALTER TABLE public.sales_client_insight
    ADD COLUMN IF NOT EXISTS dev_ready_on   date,
    ADD COLUMN IF NOT EXISTS dev_ready_rank integer;

COMMENT ON COLUMN public.sales_client_insight.dev_ready_on   IS 'На какой день клиент подготовлен менеджеру развития (cron/client-dev-prepare).';
COMMENT ON COLUMN public.sales_client_insight.dev_ready_rank IS 'Порядок выдачи в списке этого дня: 1 — первый.';

CREATE INDEX IF NOT EXISTS idx_sales_client_insight_dev_ready
    ON public.sales_client_insight (dev_ready_on, dev_ready_rank)
    WHERE dev_ready_on IS NOT NULL;

CREATE OR REPLACE FUNCTION public.sales_client_dev_prepare(
    p_day            date,
    p_dev_ids        bigint[],
    p_limit          integer,
    p_norepeat_days  integer DEFAULT 90,
    p_touch_days     integer DEFAULT 60
)
 RETURNS integer
 LANGUAGE plpgsql
 VOLATILE
AS $function$
DECLARE
    n integer;
BEGIN
    WITH picked AS (
        SELECT r.client_key, r.ord
          FROM public.sales_client_dev_ready(p_dev_ids, p_limit, p_norepeat_days, p_touch_days)
               WITH ORDINALITY AS r(group_key, client_key, client_name, client_manager_id, sphere_name,
                                    orders_count, total_summ, days_since, own_categories, suggest_categories,
                                    last_order_id, last_order_number, card_ids, entities, entity_names,
                                    anna_reason, ord)
    )
    UPDATE public.sales_client_insight i
       SET dev_ready_on = p_day, dev_ready_rank = p.ord::int
      FROM picked p
     WHERE i.client_key = p.client_key;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END;
$function$;

-- Функция пишет в базу — вызывает её только сервер.
REVOKE ALL ON FUNCTION public.sales_client_dev_prepare(date, bigint[], integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sales_client_dev_prepare(date, bigint[], integer, integer, integer) TO service_role;

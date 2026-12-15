-- Индексы под определение клиента для нужных заказов, а не для всей базы
-- (функции — 20261215_salary_client_key_scoped.sql).
-- Выполнять ВНЕ транзакции: CONCURRENTLY, запись в orders не блокируется.

-- Ключ ИНН контрагента — то же правило, что в представлении salary_order_client:
-- только цифры, 10–12 знаков, иначе ИНН нет.
CREATE OR REPLACE FUNCTION public.salary_inn_key(p_contragent jsonb)
RETURNS bigint
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
AS $function$
    SELECT CASE
        WHEN regexp_replace(COALESCE(p_contragent ->> 'INN', ''), '\D', '', 'g') ~ '^[0-9]{10,12}$'
        THEN regexp_replace(p_contragent ->> 'INN', '\D', '', 'g')::bigint
    END
$function$;

-- Прежний idx_orders_customer_alive частичный (без удалённых заказов) и запросам
-- без этого условия не подходит: они читали таблицу целиком.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_customer_all
    ON public.orders (customer_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_salary_inn_key
    ON public.orders (public.salary_inn_key(contragent));

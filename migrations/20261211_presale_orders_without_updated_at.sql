-- План дня не видел заказов, заведённых в ОКК.
--
-- Разбор 11.12.2026 (Ирина Гордеева, «2 из 12 задач»): у заказов, заведённых
-- у нас, `orders.updated_at` пустой — эту колонку писала синхронизация с
-- RetailCRM, а своя CRM её не заполняет. Отбор плана дня
-- (`sales_rop_presale_orders`) требовал `updated_at >= now() - 400 дней`, и
-- пустая дата отсекала все такие заказы: 223 заказа в работе на 139 млн ₽,
-- у Гордеевой 72, из них у 50 дата контакта сегодня или раньше. Звонки по ним
-- шли, но в план дня и в счёт «Задачи дня — сделано» не попадали.
--
-- Заказ в план отбирается по статусу (разметка «в работе») и дате контакта —
-- окно по дате правки ничего не добавляло: старше 400 дней в работе нет ни
-- одного заказа. Убираем его.
--
-- Последнее касание при пустом `updated_at` считаем от истории заказа, а если
-- её нет — от создания заказа: нетронутый с создания заказ молчит с создания.
--
-- Та же пустая дата прятала свои заказы из воронки Тамары
-- (`sales_pipeline_now`): там окно и возраст считаются теперь по касанию.
--
-- Сигнатуры функций не меняются.

CREATE OR REPLACE FUNCTION public.order_last_touch_at(p_order_id bigint)
RETURNS timestamptz
LANGUAGE sql
STABLE
AS $function$
    SELECT GREATEST(
               o.updated_at,
               (SELECT max(h.occurred_at)
                  FROM public.order_history_log h
                 WHERE h.retailcrm_order_id = o.order_id),
               o.created_at
           )
      FROM public.orders o
     WHERE o.order_id = p_order_id;
$function$;

CREATE OR REPLACE FUNCTION public.sales_rop_presale_orders()
RETURNS TABLE(order_id bigint, number text, client text, status_code text, status_name text, amount numeric,
              manager_id bigint, manager_name text, telegram_username text, contact_date date,
              last_touch_at timestamp with time zone, site text, manager_active boolean)
LANGUAGE sql
STABLE
AS $function$
    SELECT o.order_id, o.number::text,
           coalesce(o.raw_payload->'customer'->>'nickName', '')::text,
           o.status::text, coalesce(s.name, o.status)::text,
           coalesce(o.totalsumm, 0), o.manager_id,
           trim(coalesce(m.last_name, '') || ' ' || coalesce(m.first_name, ''))::text,
           coalesce(m.raw_data->>'telegram_username', '')::text,
           nullif(o.raw_payload->'customFields'->>'data_kontakta', '')::date,
           -- GREATEST пропускает пустые значения: своя CRM не пишет updated_at.
           GREATEST(
               o.updated_at,
               (SELECT max(h.occurred_at) FROM public.order_history_log h
                 WHERE h.retailcrm_order_id = o.order_id),
               o.created_at
           ),
           coalesce(o.site, o.raw_payload->>'site', '')::text,
           coalesce(m.active, false)
      FROM public.orders o
      JOIN public.crm_statuses s ON (s.code = o.status OR s.external_code = o.status)
      -- Вот источник правды: разметка «в работе» из настроек ОКК.
      JOIN public.status_settings ss ON ss.code = o.status AND ss.is_working
      LEFT JOIN public.managers m ON m.id = o.manager_id
     WHERE coalesce(o.totalsumm, 0) > 0
       AND o.crm_deleted_at IS NULL;
$function$;

CREATE OR REPLACE FUNCTION public.sales_pipeline_now(p_days integer DEFAULT 45)
RETURNS TABLE(status_name text, orders_count bigint, total_amount numeric, avg_age_days numeric)
LANGUAGE sql
STABLE
AS $function$
    WITH o AS (
        SELECT o.status, o.totalsumm, public.order_last_touch_at(o.order_id) AS touched_at
          FROM public.orders o
         WHERE o.status IN ('prepayed','availability','raschet','na-soglasovanii','v-proscete',
                            'otmenili-zakupku-smeta','ozidanie-tz','zapros-kontaktov','tender',
                            'ozhidanie-vykhoda-tendera','otlozeno','novyi-1')
    )
    SELECT s.name::text, count(*), coalesce(sum(o.totalsumm), 0),
           round(avg(EXTRACT(DAY FROM now() - o.touched_at)))
      FROM o
      JOIN public.crm_statuses s ON (s.code = o.status OR s.external_code = o.status)
     WHERE o.touched_at >= now() - make_interval(days => p_days)
     GROUP BY s.name
     ORDER BY 3 DESC;
$function$;

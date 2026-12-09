-- Задача «Развитие клиента» уважает дату следующего контакта в заказе.
--
-- Доработка 109 (Ирина Гордеева, 08.12.2026): по ООО "РАД" (заказ 23281)
-- она позвонила 28.10, записала «нет потребности, каталог отправлен» и
-- поставила следующий контакт на 06.01.2027 — а задача «напомнить о себе»
-- приходила снова почти каждый рабочий день.
--
-- Отбор на развитие смотрел только снимок отношений (`sales_client_relation`),
-- а дату контакта, которую человек поставил в заказе, — нет. У соседнего отбора
-- (`sales_dev_candidates`, миграция 20261113) эта проверка уже есть: дата в
-- будущем — обещание клиенту, автоматика его не трогает (закон 01.09.2026).
-- Здесь — то же самое. Фильтр стоит до нумерации, чтобы место в квоте дня
-- занял следующий клиент, а не пустота.

CREATE OR REPLACE FUNCTION public.sales_client_touch_candidates(p_today date, p_per_group integer DEFAULT 5)
 RETURNS TABLE(client_key text, client_name text, manager_id bigint, stage text, orders_count integer, total_summ numeric, days_since integer, last_order_id bigint, last_order_number text, last_order_amount numeric, activity text, branches integer, potential numeric)
 LANGUAGE sql
 STABLE
AS $function$
    WITH ranked AS (
        SELECT r.*,
               GREATEST(r.total_summ, r.last_order_amount) * r.potential AS weight,
               row_number() OVER (
                   PARTITION BY r.manager_id, (r.stage = 'kupil')
                   ORDER BY GREATEST(r.total_summ, r.last_order_amount) * r.potential DESC,
                            r.last_touch_at ASC NULLS LAST
               ) AS rn
          FROM public.sales_client_relation r
          LEFT JOIN public.orders o ON o.order_id = r.last_order_id
         WHERE NOT r.muted
           AND NOT r.has_open_deal
           AND r.manager_id IS NOT NULL
           AND r.next_contact_at <= p_today
           -- Колонка, а не raw_payload: чтение JSON 15 тыс. заказов шло 7 с.
           AND (o.data_kontakta IS NULL OR o.data_kontakta <= p_today)
    )
    SELECT client_key, client_name, manager_id, stage, orders_count, total_summ,
           EXTRACT(DAY FROM now() - last_touch_at)::int,
           last_order_id, last_order_number, last_order_amount,
           activity, branches, potential
      FROM ranked
     WHERE rn <= p_per_group
     ORDER BY weight DESC;
$function$;

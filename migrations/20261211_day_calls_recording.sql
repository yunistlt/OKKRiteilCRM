-- «Мой день» → «Звонки дня»: послушать разговор прямо из списка.
--
-- Список строится функцией `sales_rop_day_calls`. Запись берём с той же ноги,
-- что и расшифровку (`t`): это нога, на которой разговаривал менеджер, — её
-- выбирает `own_calls_for_period`. Отдаётся только ссылка; сам звук браузер
-- тянет через `/api/proxy/audio` и лишь по нажатию «▶».
--
-- Новая колонка в RETURNS TABLE через CREATE OR REPLACE не добавляется, поэтому
-- DROP + CREATE в одной транзакции. Старый код лишнюю колонку не читает.

BEGIN;

DROP FUNCTION IF EXISTS public.sales_rop_day_calls(date, text);

CREATE FUNCTION public.sales_rop_day_calls(p_date date, p_manager text)
RETURNS TABLE(
    call_at timestamp with time zone, direction text, duration_sec integer,
    phone text, order_number text, order_source text, order_manager_name text,
    answered boolean, transcript text, recording_url text
)
LANGUAGE sql
STABLE
AS $function$
    SELECT c.started_at,
           CASE c.direction WHEN 'outgoing' THEN 'исходящий' ELSE 'входящий' END,
           c.duration_sec,
           c.client_phone,
           z.order_number,
           z.order_source,
           z.order_manager_name,
           c.answered,
           left(t.transcript, 1500),
           t.recording_url
      FROM public.own_calls_for_period(p_date::timestamptz, (p_date + 1)::timestamptz) c
      LEFT JOIN public.own_call_orders(p_date::timestamptz, (p_date + 1)::timestamptz) z
             ON upper(z.telphin_call_id) = upper(c.telphin_call_id)
      LEFT JOIN public.raw_telphin_calls t ON t.telphin_call_id = c.telphin_call_id
     WHERE c.manager_id::text = p_manager
     ORDER BY c.started_at;
$function$;

COMMENT ON FUNCTION public.sales_rop_day_calls(date, text) IS
    'Разговоры менеджера за день из наших звонков Телфина: ноги схлопнуты, номер заказа с указанием источника (privyazka или telefon), ссылка на запись разговора.';

GRANT EXECUTE ON FUNCTION public.sales_rop_day_calls(date, text) TO anon, authenticated, service_role;

COMMIT;

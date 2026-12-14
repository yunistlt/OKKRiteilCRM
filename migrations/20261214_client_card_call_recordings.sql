-- Карточка клиента: звонки можно послушать и прочитать (Андрей 14.12.2026).
--
-- Было: в блоке «Звонки» только дата и «есть запись» — ни номера, ни самой
-- записи. Функция отдаёт ещё id звонка, номер клиента (сторона, которая не
-- мы), ссылку на запись и признак расшифровки. Сам текст расшифровки сюда не
-- идёт — его карточка берёт по кнопке, отдельным запросом.
--
-- Состав колонок меняется — CREATE OR REPLACE этого не умеет, поэтому
-- DROP + CREATE в одной транзакции. Старый код читает нужные ему колонки по
-- имени и лишних не замечает. Тело и планы запросов прежние.

BEGIN;

DROP FUNCTION IF EXISTS public.own_client_calls(text, integer);

CREATE FUNCTION public.own_client_calls(p_customer_id text, p_limit integer DEFAULT 30)
RETURNS TABLE(
    started_at timestamp with time zone,
    direction text,
    duration_sec integer,
    manager_name text,
    order_number text,
    order_source text,
    answered boolean,
    has_recording boolean,
    telphin_call_id text,
    client_number text,
    recording_url text,
    has_transcript boolean
)
LANGUAGE sql
STABLE
AS $function$
    -- Клиента ищем по колонке `customer`, а не по `raw_payload->'customer'`:
    -- на колонке есть индекс `idx_orders_customer_id`, а на выражении из
    -- raw_payload — нет, и запрос уходил в полный проход по 38 794 заказам.
    -- Значения сверены: расхождений между ними ноль.
    WITH telefony AS (
        SELECT DISTINCT right(regexp_replace(p, '[^0-9]', '', 'g'), 10) AS num
          FROM public.orders o
          CROSS JOIN LATERAL unnest(ARRAY[o.phone, o.raw_payload->>'additionalPhone']) AS p
         WHERE o.customer->>'id' = p_customer_id
           AND coalesce(p, '') <> ''
    ),
    nomera AS (
        SELECT num FROM telefony WHERE length(num) = 10
    ),
    -- Два отдельных прохода по индексам вместо одного с OR: с `IN (...) OR
    -- IN (...)` планировщик индексы не берёт и идёт по всей таблице звонков
    -- (238 МБ, 12 секунд на запрос). Через UNION ALL каждая ветка — свой
    -- индексный поиск, и один дубль на звонок «сам себе» снимает DISTINCT ON.
    nogi AS (
        SELECT t.telphin_call_id, t.started_at, t.direction, coalesce(t.duration_sec, 0) AS duration_sec,
               trim(t.manager_extension) AS extension,
               public.call_answered(t.raw_payload, t.recording_url) AS answered,
               (t.recording_url IS NOT NULL) AS has_recording,
               CASE WHEN t.direction = 'outgoing' THEN t.to_number ELSE t.from_number END AS client_number,
               t.recording_url,
               (coalesce(t.transcript, '') <> '') AS has_transcript
          FROM public.raw_telphin_calls t
          JOIN nomera n ON n.num = t.from_number_normalized
        UNION ALL
        SELECT t.telphin_call_id, t.started_at, t.direction, coalesce(t.duration_sec, 0) AS duration_sec,
               trim(t.manager_extension) AS extension,
               public.call_answered(t.raw_payload, t.recording_url) AS answered,
               (t.recording_url IS NOT NULL) AS has_recording,
               CASE WHEN t.direction = 'outgoing' THEN t.to_number ELSE t.from_number END AS client_number,
               t.recording_url,
               (coalesce(t.transcript, '') <> '') AS has_transcript
          FROM public.raw_telphin_calls t
          JOIN nomera n ON n.num = t.to_number_normalized
    ),
    zvonki AS (
        SELECT DISTINCT ON (nogi.telphin_call_id) nogi.*
          FROM nogi
         ORDER BY nogi.telphin_call_id
    ),
    -- Один звонок бывает привязан к НЕСКОЛЬКИМ заказам (ограничение таблицы —
    -- пара «звонок + заказ»): у клиента 11550 один входящий 30.09 висит на
    -- девяти заказах, и без выбора одного из них карточка показывала один
    -- разговор девять раз. Берём ту же очерёдность, что и `call_order_link`.
    privyazka AS (
        SELECT DISTINCT ON (upper(m.telphin_call_id))
               upper(m.telphin_call_id) AS call_key,
               m.retailcrm_order_id AS order_id
          FROM public.call_order_matches m
         WHERE m.match_type <> 'ai_suggested'
           AND upper(m.telphin_call_id) IN (SELECT upper(z.telphin_call_id) FROM zvonki z)
         ORDER BY upper(m.telphin_call_id),
                  CASE m.match_type
                      WHEN 'okk_card' THEN 1
                      WHEN 'manual'   THEN 2
                      WHEN 'okk_auto' THEN 3
                      WHEN 'retailcrm' THEN 4
                      ELSE 9
                  END,
                  m.matched_at DESC
    )
    SELECT z.started_at,
           CASE z.direction WHEN 'outgoing' THEN 'исходящий' ELSE 'входящий' END,
           z.duration_sec,
           e.manager_name,
           o.number::text,
           CASE WHEN o.order_id IS NULL THEN NULL ELSE 'privyazka' END,
           z.answered,
           z.has_recording,
           z.telphin_call_id,
           z.client_number,
           z.recording_url,
           z.has_transcript
      FROM zvonki z
      LEFT JOIN public.manager_by_extension e ON e.extension = z.extension
      -- Номер заказа только там, где привязка установлена: по телефону он здесь
      -- и так найден, называть его привязкой нельзя.
      LEFT JOIN privyazka p ON p.call_key = upper(z.telphin_call_id)
      LEFT JOIN public.orders o ON o.order_id = p.order_id
     ORDER BY z.started_at DESC
     LIMIT p_limit;
$function$;

COMMENT ON FUNCTION public.own_client_calls(text, integer) IS
    'Разговоры клиента из наших звонков Телфина: клиент найден по телефонам его заказов (последние десять цифр, под индекс). Заменила чтение мёртвой retailcrm_calls в карточке клиента. С 14.12.2026 отдаёт id звонка, номер клиента, ссылку на запись и признак расшифровки.';

GRANT EXECUTE ON FUNCTION public.own_client_calls(text, integer) TO service_role;

COMMIT;

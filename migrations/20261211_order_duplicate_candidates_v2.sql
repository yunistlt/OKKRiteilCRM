-- ============================================================================
-- Кандидаты в дубли, вторая версия: два вида дублей (владелец 11.12.2026).
--
--   1. Повтор заявки того же клиента — скорее всего, сбой распознавания:
--      совпали карточка клиента, ИНН, почта или телефон. kind = 'repeat'.
--   2. Дубль на тендер — объявлен тендер, к нам приходят разные организации
--      за одними и теми же изделиями, купит одна. kind = 'tender': другой
--      клиент, но хотя бы одна позиция совпала по товару И количеству.
--      Правило позиции — то же, что у зарплаты (lib/salary/tender-duplicates.ts,
--      orderItemKeys/itemsIntersect): товар по xmlId / артикулу / внешнему
--      коду, плюс — по наименованию (позицию, вписанную руками, иначе не
--      сравнить). Услуги («Доставка», «Монтаж»…) не сравниваем: одна строка
--      «Доставка ×1» роднила все заказы подряд (проверено 11.12.2026: 101 пара
--      → 54, из них 43 уже помечены тендером или дублем вручную).
--
-- Прежняя `order_duplicate_candidates` (сходство всего состава текстом, без
-- количества) остаётся как была: код переходит на эту при выкатке.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.order_duplicate_candidates_v2(
    p_order_ids        bigint[],
    p_window_days      int  DEFAULT 30,
    p_common_contact   int  DEFAULT 5,
    p_service_items    text DEFAULT '(доставк|монтаж|упаковк|погрузк|разгрузк|транспортн|сборк)'
)
 RETURNS TABLE(
    order_id         bigint,
    dup_order_id     bigint,
    dup_number       text,
    dup_status       text,
    dup_manager_id   bigint,
    dup_created_at   timestamptz,
    dup_client       text,
    matched_by       text[],
    kind             text,
    matched_items    text
 )
 LANGUAGE sql
 STABLE
AS $function$
    -- Статус в заказе лежит нашим кодом (`code`) или старым кодом RetailCRM
    -- (`external_code`) — берём оба. Пустые коды убираем: `x IN (…, NULL)`
    -- даёт не «нет», а NULL, и закрытым не считался бы ни один заказ.
    WITH closed AS (
        SELECT k
          FROM public.crm_statuses s
          JOIN public.crm_status_groups g ON g.id = s.group_id
          CROSS JOIN LATERAL (VALUES (s.code), (s.external_code)) v(k)
         WHERE g.name IN ('Отменен', 'Выполнен')
           AND COALESCE(k, '') <> ''
    ),
    -- Приметы заказа одной формой — и для проверяемых, и для кандидатов.
    card AS NOT MATERIALIZED (
        SELECT o.order_id,
               o.number,
               o.status,
               o.manager_id,
               o.created_at,
               COALESCE(o.status IN (SELECT k FROM closed), false) AS is_closed,
               COALESCE(NULLIF(o.contragent_name, ''), NULLIF(o.customer_name, ''),
                        NULLIF(o.raw_payload->'contragent'->>'legalName', ''),
                        NULLIF(o.raw_payload->'customer'->>'nickName', '')) AS client_name,
               COALESCE(c.merged_into, o.customer_id) AS client_key,
               NULLIF(COALESCE(NULLIF(trim(c.inn), ''), trim(o.raw_payload->'contragent'->>'INN')), '') AS inn,
               NULLIF(lower(trim(o.email)), '') AS email,
               ARRAY(
                   SELECT p FROM (VALUES
                       (right(regexp_replace(COALESCE(o.phone, ''), '\D', '', 'g'), 10)),
                       (right(regexp_replace(COALESCE(o."additionalPhone", ''), '\D', '', 'g'), 10))
                   ) v(p)
                   WHERE length(p) = 10
               ) AS phones,
               COALESCE(o.raw_payload->'items', '[]'::jsonb) AS items
          FROM public.orders o
          LEFT JOIN public.clients c ON c.id = o.customer_id
         WHERE o.crm_deleted_at IS NULL
    ),
    src AS (
        SELECT * FROM card WHERE card.order_id = ANY(p_order_ids)
    ),
    bounds AS (
        SELECT min(created_at) - make_interval(days => p_window_days) AS lo,
               max(created_at) + make_interval(days => p_window_days) AS hi
          FROM src
    ),
    cand AS (
        SELECT card.*
          FROM card, bounds
         WHERE card.created_at BETWEEN bounds.lo AND bounds.hi
           AND NOT card.is_closed
    ),
    -- Общие контакты считаем за год: в окне 30 дней их не распознать.
    common_email AS (
        SELECT lower(trim(o.email)) AS email
          FROM public.orders o
         WHERE o.created_at > now() - interval '365 days'
           AND COALESCE(o.email, '') <> ''
         GROUP BY 1
        HAVING count(DISTINCT o.customer_id) >= p_common_contact
    ),
    common_phone AS (
        SELECT right(regexp_replace(o.phone, '\D', '', 'g'), 10) AS phone
          FROM public.orders o
         WHERE o.created_at > now() - interval '365 days'
           AND COALESCE(o.phone, '') <> ''
         GROUP BY 1
        HAVING count(DISTINCT o.customer_id) >= p_common_contact
    ),
    pairs AS (
        SELECT s.order_id,
               d.order_id   AS dup_order_id,
               d.number     AS dup_number,
               d.status     AS dup_status,
               d.manager_id AS dup_manager_id,
               d.created_at AS dup_created_at,
               d.client_name AS dup_client,
               array_remove(ARRAY[
                   CASE WHEN d.client_key = s.client_key THEN 'client' END,
                   CASE WHEN d.inn = s.inn THEN 'inn' END,
                   CASE WHEN d.email = s.email
                         AND s.email NOT IN (SELECT email FROM common_email) THEN 'email' END,
                   CASE WHEN EXISTS (
                            SELECT 1 FROM unnest(s.phones) p
                             WHERE p = ANY(d.phones)
                               AND p NOT IN (SELECT phone FROM common_phone)
                        ) THEN 'phone' END,
                   CASE WHEN common.items IS NOT NULL THEN 'items' END
               ], NULL) AS matched_by,
               common.items AS matched_items
          FROM src s
          JOIN cand d
            ON d.order_id <> s.order_id
           AND abs(extract(epoch FROM (d.created_at - s.created_at))) <= p_window_days * 86400
          -- Общие позиции: тот же товар и то же количество. Разные «пустышки»
          -- слева и справа — чтобы пустое не равнялось пустому.
          LEFT JOIN LATERAL (
              SELECT string_agg(DISTINCT
                         COALESCE(NULLIF(btrim(si->>'productName'), ''), 'позиция')
                         || ' — ' || COALESCE(si->>'quantity', '?') || ' шт.', '; ') AS items
                FROM jsonb_array_elements(s.items) si
                JOIN jsonb_array_elements(d.items) di
                  ON COALESCE((si->>'quantity')::numeric, 0) = COALESCE((di->>'quantity')::numeric, 0)
                 AND (
                     COALESCE(NULLIF(lower(btrim(si->'offer'->>'xmlId')), ''), '#s')
                         = COALESCE(NULLIF(lower(btrim(di->'offer'->>'xmlId')), ''), '#d')
                     OR COALESCE(NULLIF(lower(btrim(si->'offer'->>'article')), ''), '#s')
                         = COALESCE(NULLIF(lower(btrim(di->'offer'->>'article')), ''), '#d')
                     OR COALESCE(NULLIF(lower(btrim(si->'offer'->>'externalId')), ''), '#s')
                         = COALESCE(NULLIF(lower(btrim(di->'offer'->>'externalId')), ''), '#d')
                     OR COALESCE(NULLIF(regexp_replace(lower(btrim(si->>'productName')), '\s+', ' ', 'g'), ''), '#s')
                         = COALESCE(NULLIF(regexp_replace(lower(btrim(di->>'productName')), '\s+', ' ', 'g'), ''), '#d')
                 )
               WHERE lower(COALESCE(si->>'productName', '')) !~ p_service_items
          ) common ON true
    ),
    typed AS (
        SELECT pairs.*,
               -- Совпал клиент (карточка, ИНН, почта, телефон) — это повтор
               -- заявки этого клиента. Только позиции — дубль на тендер.
               CASE WHEN matched_by && ARRAY['client', 'inn', 'email', 'phone'] THEN 'repeat' ELSE 'tender' END AS kind
          FROM pairs
    )
    SELECT order_id, dup_order_id, dup_number, dup_status, dup_manager_id, dup_created_at, dup_client,
           matched_by, kind, matched_items
      FROM typed
     WHERE cardinality(matched_by) > 0
     ORDER BY order_id, kind, cardinality(matched_by) DESC, dup_created_at DESC;
$function$;

COMMENT ON FUNCTION public.order_duplicate_candidates_v2(bigint[], int, int, text) IS
    'Кандидаты в дубли двух видов: повтор заявки того же клиента (карточка, ИНН, почта, телефон) и дубль на тендер (другой клиент, та же позиция по товару и количеству). Окно ±30 дней, закрытые не предлагаем. Владелец 11.12.2026.';

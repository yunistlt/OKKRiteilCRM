-- ============================================================================
-- Похожие заказы: кандидаты в дубли для конкретных заказов.
--
-- Просьба владельца 11.12.2026: девочки часто проверяют новый заказ на дубль,
-- а в «Моём дне» этого нет. Ищем по номеру заказа — для Семёна («проверь на
-- дубль 900895») и для пометки на новых заявках в «Моём дне».
--
-- Чем отличается от `orders_duplicate_ids` (фильтр списка заказов): там
-- совпадение только по карточке клиента. Карточек у одного клиента бывает
-- несколько (сайт, почта, звонок) — дубль из другой карточки не находился.
-- Здесь совпадением считается ЛЮБОЕ из:
--   client — та же карточка клиента (с учётом объединённых карточек);
--   inn    — тот же ИНН (из карточки клиента, иначе из контрагента заказа);
--   email  — та же почта;
--   phone  — тот же телефон (последние 10 цифр, основной или дополнительный);
--   items  — тот же состав (оба заполнены, сходство текста ≥ 0,9). Так
--            ловится дубль на тендер: одно изделие просят разные посредники.
--            Порог 0,9 проверен 11.12.2026 на 50 свежих заказах: при 0,5
--            107 пар «похожего» шкафа у разных клиентов (шум), при 0,9 —
--            12 пар, и все с одинаковым составом, половина уже помечена
--            «Дубль на тендер» / «Дубль заявки».
--
-- Окно — 30 дней в обе стороны (решение владельца 11.12.2026: «14 мало»).
-- Закрытые заказы (группы «Отменен» и «Выполнен» из справочника статусов) не
-- предлагаем: работу они не задваивают.
--
-- Общий контакт — не примета клиента. Почта или телефон, которые за год
-- встречались у пяти и больше разных клиентов (свой ящик менеджера, номер
-- 8-800, телефон посредника), совпадением не считаются. Порог — параметр.
--
-- Это кандидаты на проверку человеком: функция ничего не помечает.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.order_duplicate_candidates(
    p_order_ids        bigint[],
    p_window_days      int  DEFAULT 30,
    p_items_similarity real DEFAULT 0.9,
    p_common_contact   int  DEFAULT 5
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
    items_similarity real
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
               NULLIF(trim(o.items_text), '') AS items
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
                   CASE WHEN s.items IS NOT NULL AND d.items IS NOT NULL
                         AND similarity(s.items, d.items) >= p_items_similarity THEN 'items' END
               ], NULL) AS matched_by,
               CASE WHEN s.items IS NOT NULL AND d.items IS NOT NULL
                    THEN similarity(s.items, d.items) END AS items_similarity
          FROM src s
          JOIN cand d
            ON d.order_id <> s.order_id
           AND abs(extract(epoch FROM (d.created_at - s.created_at))) <= p_window_days * 86400
    )
    SELECT *
      FROM pairs
     WHERE cardinality(matched_by) > 0
     ORDER BY order_id, cardinality(matched_by) DESC, items_similarity DESC NULLS LAST, dup_created_at DESC;
$function$;

COMMENT ON FUNCTION public.order_duplicate_candidates(bigint[], int, real, int) IS
    'Похожие незакрытые заказы в окне ±30 дней: та же карточка, ИНН, почта, телефон или похожий состав (просьба владельца 11.12.2026). Кандидаты на проверку человеком — для Семёна и «Моего дня».';

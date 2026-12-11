-- ============================================================================
-- Семён ищет клиента по похожести, а не буква в букву.
--
-- Андрей 11.12.2026: «какие были заказы у АО " ИТЕКО Ресурс"» — Семён ответил
-- «поиск по клиенту завершился таймаутом». Две причины:
--   1. Поиск шёл `ilike '%АО " ИТЕКО Ресурс"%'` по JSON заказа (customer->>
--      nickName) — разбор JSON в каждой из 38 000 строк, таймаут.
--   2. Даже быстрый — он бы не нашёл: карточка называется «АО «ИТЕКО Ресурс»»,
--      а человек написал кавычки по-другому и с пробелом.
--
-- Здесь ищем КАРТОЧКУ клиента (на её названия есть gin_trgm индексы), заказы
-- потом берутся по customer_id — тоже по индексу.
--
-- Как сравниваем:
--   * форма собственности (АО, ООО, ИП…), кавычки и знаки препинания
--     отбрасываются, ё = е;
--   * все слова нашлись в названии — точное попадание;
--   * иначе — похожие названия (pg_trgm word_similarity ≥ 0.5): опечатка,
--     пропущенная буква, другое написание.
--   * запрос из 10–12 цифр — ИНН.
--
-- Замер на боевой базе 11.12.2026: «итко ресурс» (с опечаткой) — 26 мс,
-- Bitmap Index Scan по clients_company_name_trgm.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.consultant_find_clients(q text, max_rows int DEFAULT 10)
RETURNS TABLE (
    id bigint,
    company_name text,
    contact_name text,
    inn text,
    merged_into bigint,
    score real,
    match text
)
LANGUAGE plpgsql
STABLE
-- Порог похожести для оператора <% (по умолчанию 0.6 — слишком строго для
-- опечатки в коротком названии).
SET pg_trgm.word_similarity_threshold = 0.5
AS $function$
DECLARE
    digits text := regexp_replace(coalesce(q, ''), '\D', '', 'g');
    normalized text;
    words text[];
    -- Самое длинное слово: по нему кандидаты берутся из индекса.
    anchor text;
BEGIN
    -- ИНН: запрос только из цифр (с пробелами), 10 или 12 знаков.
    IF digits <> '' AND length(digits) IN (10, 12)
       AND regexp_replace(coalesce(q, ''), '[\s\-]', '', 'g') = digits THEN
        RETURN QUERY
        SELECT c.id::bigint, c.company_name, c.contact_name, c.inn,
               c.merged_into::bigint, 1::real, 'inn'::text
        FROM public.clients c
        WHERE c.inn = digits
        LIMIT max_rows;
        RETURN;
    END IF;

    normalized := lower(coalesce(q, ''));
    normalized := replace(normalized, 'ё', 'е');
    normalized := regexp_replace(normalized, '[^a-zа-я0-9]+', ' ', 'g');
    -- Форма собственности — не часть названия: «АО ИТЕКО» и «ИТЕКО» одно.
    normalized := regexp_replace(
        ' ' || normalized || ' ',
        ' (ооо|оао|зао|пао|ао|нао|ип|чп|ано|нко|гуп|муп|фгуп|гбу|гку|мбу|мку|фгбу|llc|ltd) ',
        ' ', 'g');
    -- Второй проход: соседние формы («ООО ТД») перекрывались пробелом.
    normalized := regexp_replace(
        ' ' || normalized || ' ',
        ' (ооо|оао|зао|пао|ао|нао|ип|чп|ано|нко|гуп|муп|фгуп|гбу|гку|мбу|мку|фгбу|llc|ltd) ',
        ' ', 'g');
    normalized := btrim(regexp_replace(normalized, '\s+', ' ', 'g'));

    IF normalized = '' THEN
        RETURN;
    END IF;

    words := regexp_split_to_array(normalized, ' ');
    SELECT w INTO anchor FROM unnest(words) w ORDER BY length(w) DESC LIMIT 1;

    RETURN QUERY
    WITH exact AS (
        -- Все слова есть в названии компании или в имени контакта.
        SELECT c.id, 1::real AS score, 'exact'::text AS match
        FROM public.clients c
        WHERE (c.company_name ILIKE '%' || anchor || '%' OR c.contact_name ILIKE '%' || anchor || '%')
          AND (NOT EXISTS (
                SELECT 1 FROM unnest(words) w
                WHERE coalesce(c.company_name, '') NOT ILIKE '%' || w || '%'
            )
           OR NOT EXISTS (
                SELECT 1 FROM unnest(words) w
                WHERE coalesce(c.contact_name, '') NOT ILIKE '%' || w || '%'
            ))
        LIMIT max_rows * 5
    ),
    alike AS (
        SELECT c.id,
               greatest(word_similarity(normalized, coalesce(c.company_name, '')),
                        word_similarity(normalized, coalesce(c.contact_name, '')))::real AS score,
               'similar'::text AS match
        FROM public.clients c
        WHERE (normalized <% c.company_name OR normalized <% c.contact_name)
          -- Нашлось точно — похожие не подмешиваем: по «ИТЕКО Ресурс» иначе
          -- в ответ попадали заказы чужого «ООО Ресурс».
          AND NOT EXISTS (SELECT 1 FROM exact)
        ORDER BY 2 DESC
        LIMIT max_rows
    ),
    found AS (
        SELECT * FROM exact
        UNION ALL
        SELECT * FROM alike
    ),
    /**
     * Слитая карточка (merged_into) подменяется главной: заказы после
     * объединения живут там, а дубль с нулём заказов в ответе только путает.
     * Одна главная — одна строка, с лучшей оценкой из её дублей.
     */
    main_cards AS (
        SELECT DISTINCT ON (coalesce(d.merged_into, d.id))
               coalesce(d.merged_into, d.id) AS id, f.score, f.match
        FROM found f
        JOIN public.clients d ON d.id = f.id
        ORDER BY coalesce(d.merged_into, d.id), f.score DESC
    )
    SELECT c.id::bigint, c.company_name, c.contact_name, c.inn,
           c.merged_into::bigint, m.score, m.match
    FROM main_cards m
    JOIN public.clients c ON c.id = m.id
    -- Точные выше похожих; среди равных — тот, у кого больше заказов.
    ORDER BY m.score DESC, c.orders_count DESC NULLS LAST, c.id DESC
    LIMIT max_rows;
END;
$function$;

COMMENT ON FUNCTION public.consultant_find_clients(text, int) IS
    'Поиск карточки клиента для Семёна: без формы собственности, кавычек и знаков, ё=е; все слова — exact, иначе похожие по pg_trgm (порог 0.5); 10/12 цифр — ИНН.';

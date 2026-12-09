-- ============================================================================
-- Поиск заказа: пробел — такой же знак, как дефис; число — целиком.
--
-- Правило владельца 09.12.2026: «мы не учитываем знаки препинания и дефисов и
-- пробелов в поиске». «РШС 5 120», «РШС-5-120» и «ршс5120» — один запрос.
--
-- Повод — Ирина Гордеева 09.12.2026: по «РШС 5 120» выдавалось 300 заказов,
-- нужных из них 67. Запрос с пробелами резался на ршс · 5 · 120, и каждый
-- кусок искался как часть строки: «5» находилось в «15», «120» — в «1200»
-- (размер 1900x1200x600). Так РШС-15-120 подходил под запрос по всем кускам.
-- Без пробелов («РШС-5-120») поиск уже работал как обозначение и выдавал
-- только нужное — разница между пробелом и дефисом и была ошибкой.
--
-- Как теперь:
--   1. Запрос целиком, куски подряд, между ними любые знаки или ничего —
--      ранг 1100, сверху.
--   2. Запрос — ОБОЗНАЧЕНИЕ (только числа и короткие сокращения: «РШС 5 120»,
--      «ШСО 22М», «РШС-15-120-18») и подряд нашлось — больше ничего не
--      показываем: изделие либо есть, либо нет. Замер 09.12.2026: «РШС 5 120»
--      подряд — 88 заказов, вразброс — ещё 78 чужих («РШС-5Э-120»,
--      «РШС-15-120-18» с «5 шт» в составе).
--   3. В запросе есть обычное слово («стеллаж на 12 пар») — ниже идут заказы,
--      где слова стоят вразброс: «12 пар стеллаж» и «стеллаж на 12 пар»
--      находят одно и то же (правило 20.10.2026). Замер: подряд — 1 заказ,
--      вразброс — 56, и все они нужные («Вираж-Эконом. Односторонний На 12
--      пар»).
--   4. Число везде ищется целиком: «5» не находит «15», «120» не находит
--      «1200». Так уже работает поиск по каталогу (22.10.2026).
--
-- Нагрузка: кандидатов по-прежнему отбирает gin_trgm индекс (ILIKE по каждому
-- слову), регулярное выражение проверяется только на отобранных строках.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.orders_search_ranked(q text, max_rows int DEFAULT 2000)
RETURNS TABLE (order_id bigint, rank int)
LANGUAGE plpgsql
STABLE
AS $function$
DECLARE
    -- Запрос без знаков препинания и регистра: «СТ-15» и «ст 15» — одно и то же.
    normalized text := btrim(regexp_replace(lower(coalesce(q, '')), '[^a-zа-яё0-9]+', ' ', 'g'));
    words text[];
    -- Каждое слово как образец: число — целиком, не куском другого числа.
    word_res text[];
    -- Весь запрос подряд: между кусками любые знаки, пробел или ничего.
    phrase_re text;
    -- Самое длинное слово запроса: им отбираем кандидатов по индексу.
    anchor text;
    found_rows int;
    /**
     * Обозначение изделия: все куски — числа, сокращения до четырёх букв или
     * буквы с цифрами («22м», «sl1»), и хоть в одном есть цифра.
     */
    designation boolean;
    /**
     * Сколько заказов с НЕПОЛНЫМ совпадением разбираем. Неполные совпадения
     * считаются перебором, а одно слово вроде «стеллаж» поднимает тысячи
     * заказов; у базы слабый диск (закон владельца 16.10.2026).
     */
    partial_limit int := 500;
BEGIN
    IF normalized = '' THEN
        RETURN;
    END IF;

    words := regexp_split_to_array(normalized, ' ');
    SELECT w INTO anchor FROM unnest(words) AS w ORDER BY length(w) DESC LIMIT 1;

    -- В словах только буквы и цифры: экранировать в образце нечего.
    SELECT array_agg(CASE WHEN t.w ~ '^[0-9]+$' THEN '(?<![0-9])' || t.w || '(?![0-9])' ELSE t.w END
                     ORDER BY t.ord)
      INTO word_res
      FROM unnest(words) WITH ORDINALITY AS t(w, ord);
    phrase_re := array_to_string(word_res, '[^a-zа-яё0-9]*');
    designation := normalized ~ '[0-9]'
        AND NOT EXISTS (
            SELECT 1 FROM unnest(words) AS w
            WHERE w !~ '^([0-9]+|[a-zа-яё]{1,4}|[a-zа-яё0-9]*[0-9][a-zа-яё0-9]*)$'
        );

    /**
     * 1. Запрос целиком, подряд.
     *
     * ILIKE по каждому слову отбирает кандидатов по индексу; образец всей
     * фразы проверяем только на них.
     */
    RETURN QUERY
    SELECT o.order_id, 1100
    FROM public.orders o
    WHERE NOT EXISTS (
            SELECT 1 FROM unnest(words) AS w
            WHERE coalesce(o.search_text, '') NOT ILIKE '%' || w || '%'
              AND coalesce(o.items_text, '') NOT ILIKE '%' || w || '%'
        )
      AND (coalesce(o.search_text, '') ILIKE '%' || anchor || '%'
           OR coalesce(o.items_text, '') ILIKE '%' || anchor || '%')
      AND (lower(coalesce(o.search_text, '')) ~ phrase_re
           OR lower(coalesce(o.items_text, '')) ~ phrase_re)
    ORDER BY o.order_id DESC
    LIMIT max_rows;

    GET DIAGNOSTICS found_rows = ROW_COUNT;
    -- Обозначение нашлось подряд — это и есть ответ. Одно слово подряд и по
    -- отдельности — одно и то же, второй проход ничего не добавит.
    IF (found_rows > 0 AND designation) OR array_length(words, 1) = 1 OR found_rows >= max_rows THEN
        RETURN;
    END IF;

    /**
     * 2. Слова в любом порядке — ниже найденного подряд (его не повторяем).
     *
     * Все слова нашлись — 1000. Часть слов — по 10 за слово, но не меньше
     * половины: одно слово из четырёх — шум, а не ответ.
     */
    RETURN QUERY
    WITH
    full_match AS (
        SELECT o.order_id, 1000 AS rank
        FROM public.orders o
        WHERE NOT EXISTS (
                SELECT 1 FROM unnest(words) AS w
                WHERE coalesce(o.search_text, '') NOT ILIKE '%' || w || '%'
                  AND coalesce(o.items_text, '') NOT ILIKE '%' || w || '%'
            )
          AND (coalesce(o.search_text, '') ILIKE '%' || anchor || '%'
               OR coalesce(o.items_text, '') ILIKE '%' || anchor || '%')
          AND NOT EXISTS (
                SELECT 1 FROM unnest(word_res) AS r
                WHERE lower(coalesce(o.search_text, '')) !~ r
                  AND lower(coalesce(o.items_text, '')) !~ r
            )
          AND NOT (lower(coalesce(o.search_text, '')) ~ phrase_re
                   OR lower(coalesce(o.items_text, '')) ~ phrase_re)
        LIMIT max_rows - found_rows
    ),
    candidates AS (
        SELECT c0.order_id, c0.s, c0.i
        FROM (
            SELECT o.order_id, lower(coalesce(o.search_text, '')) AS s, lower(coalesce(o.items_text, '')) AS i
            FROM public.orders o
            WHERE (coalesce(o.search_text, '') ILIKE '%' || anchor || '%'
                   OR coalesce(o.items_text, '') ILIKE '%' || anchor || '%')
              AND o.order_id NOT IN (SELECT f.order_id FROM full_match f)
            LIMIT partial_limit
        ) c0
        WHERE NOT (c0.s ~ phrase_re OR c0.i ~ phrase_re)
    ),
    partial_match AS (
        SELECT c.order_id, m.matched * 10 AS rank
        FROM candidates c
        CROSS JOIN LATERAL (
            SELECT count(*)::int AS matched
            FROM unnest(word_res) AS r
            WHERE c.s ~ r OR c.i ~ r
        ) m
        WHERE m.matched * 2 >= array_length(words, 1)
    )
    SELECT m.order_id, m.rank::int
    FROM (
        SELECT f.order_id, f.rank FROM full_match f
        UNION ALL
        SELECT p.order_id, p.rank FROM partial_match p WHERE p.rank > 0
    ) m
    ORDER BY m.rank DESC, m.order_id DESC
    LIMIT max_rows - found_rows;
END;
$function$;

COMMENT ON FUNCTION public.orders_search_ranked(text, int) IS
    'Поиск заказов по покупателю и составу: без учёта регистра, знаков и пробелов. Запрос целиком подряд — 1100 (для обозначения вроде «РШС 5 120» — и только он); ниже слова в любом порядке (все — 1000, часть — 10 за слово). Число ищется целиком.';

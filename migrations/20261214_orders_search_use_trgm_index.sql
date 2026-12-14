-- Поиск заказов: отбор по индексу вместо перебора всей таблицы.
--
-- 14.12.2026, свободный поиск дубля в карточке заказа (900938): на проде
-- запрос шёл 5–12 с, первый «холодный» упирался в предел базы 8 с и
-- падал с ошибкой. Поиск в списке заказов страдал тем же.
--
-- Причина: условие отбора по якорю было записано как
-- `coalesce(o.search_text, '') ILIKE ...`. Индексы gin_trgm построены по
-- самим колонкам, а не по coalesce(...), — база их не брала и перебирала
-- все ~39 тыс. заказов (замер: Seq Scan, 39 201 строка отброшена).
--
-- Правка — только в трёх условиях по якорю: `o.search_text ILIKE ...`.
-- Смысл тот же: у пустого поля ILIKE даёт NULL, а NULL OR NULL отсекает
-- строку так же, как false. Остальное тело — как в
-- 20261210_orders_search_spaces_as_dashes.sql (снято с боевой базы).
--
-- Замер на боевой базе (было → стало): «выкатным подом» 12 727 → 288 мс,
-- «печь омск» 1 718 → 181 мс, «СНОЛЭКС 900/1100» 1 507 → 107 мс. Выдача та
-- же; у запросов с числом совпадений больше предела меняется только хвост
-- за пределом (первые 30 одинаковы) — он и раньше брался произвольно.

CREATE OR REPLACE FUNCTION public.orders_search_ranked(q text, max_rows integer DEFAULT 2000)
 RETURNS TABLE(order_id bigint, rank integer)
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
    -- Запрос без знаков препинания и регистра: «СТ-15» и «ст 15» — одно и то же.
    normalized text := btrim(regexp_replace(lower(coalesce(q, '')), '[^a-zа-яё0-9]+', ' ', 'g'));
    -- Все куски запроса по порядку — из них собирается образец фразы.
    tokens text[];
    -- Слова для отбора и счёта: без повторов и одиночных знаков (доработка 103).
    words text[];
    -- Образец каждого слова: число целиком, размер с любой «x».
    word_res text[];
    -- Весь запрос подряд: между кусками любые знаки, пробел или ничего.
    phrase_re text;
    -- Пары соседних слов запроса — по ним видно, то ли это изделие (см. partial_match).
    pairs text[];
    -- Самое длинное слово запроса, но не размер: им отбираем кандидатов.
    anchor text;
    /**
     * Обозначение изделия: все куски — числа, сокращения до четырёх букв или
     * куски с цифрами («22м», «sl1», «1900x1400»), и хоть в одном есть цифра.
     */
    designation boolean;
    found_rows int;
    /**
     * Сколько заказов с НЕПОЛНЫМ совпадением разбираем. Одно слово вроде
     * «стеллаж» поднимает тысячи заказов, а у базы слабый диск (закон
     * владельца 16.10.2026): человеку нужны верхние строки, а не весь перебор.
     */
    partial_limit int := 500;
BEGIN
    IF normalized = '' THEN
        RETURN;
    END IF;

    tokens := regexp_split_to_array(normalized, ' ');

    /**
     * Слова — без повторов и без одиночных знаков (доработка 103, Ирина
     * Гордеева 04.12.2026): в полном названии «Страж 5.1 … Ranger-5.1» «5» и
     * «1» шли по три раза и сами набирали половину порога. Одиночные знаки
     * не теряются: они входят в образец фразы.
     */
    SELECT coalesce(array_agg(DISTINCT w), ARRAY[]::text[]) INTO words
      FROM unnest(tokens) AS w
     WHERE length(w) > 1;
    IF coalesce(array_length(words, 1), 0) = 0 THEN
        words := tokens;
    END IF;

    /**
     * Якорь — самое длинное слово, но не размер и не голое число (доработка
     * 103): по размеру «1900x1400x620» отсекался заказ 53721, записанный без
     * размера.
     */
    SELECT w INTO anchor FROM unnest(words) AS w
     ORDER BY (w ~ '^[0-9]+([xх][0-9]+)*$') ASC, length(w) DESC
     LIMIT 1;

    SELECT coalesce(array_agg(DISTINCT t.a || ' ' || t.b), ARRAY[]::text[]) INTO pairs
      FROM (
        SELECT x.w AS a, lead(x.w) OVER (ORDER BY x.n) AS b
          FROM unnest(tokens) WITH ORDINALITY AS x(w, n)
      ) t
     WHERE t.b IS NOT NULL;

    /**
     * Образец куска. В кусках только буквы и цифры — экранировать нечего.
     * Начинается или кончается цифрой — по краю не должно быть другой цифры:
     * «5» не находит «15», «120» — «1200». «x» между цифрами — любая.
     */
    SELECT string_agg(
               (CASE WHEN t.w ~ '^[0-9]' THEN '(?<![0-9])' ELSE '' END)
            || regexp_replace(t.w, '([0-9])[xх](?=[0-9])', '\1[xх]', 'g')
            || (CASE WHEN t.w ~ '[0-9]$' THEN '(?![0-9])' ELSE '' END),
               '[^a-zа-яё0-9]*' ORDER BY t.n)
      INTO phrase_re
      FROM unnest(tokens) WITH ORDINALITY AS t(w, n);

    SELECT array_agg(
               (CASE WHEN w ~ '^[0-9]' THEN '(?<![0-9])' ELSE '' END)
            || regexp_replace(w, '([0-9])[xх](?=[0-9])', '\1[xх]', 'g')
            || (CASE WHEN w ~ '[0-9]$' THEN '(?![0-9])' ELSE '' END))
      INTO word_res
      FROM unnest(words) AS w;

    designation := normalized ~ '[0-9]'
        AND NOT EXISTS (
            SELECT 1 FROM unnest(tokens) AS w
            WHERE w !~ '^([0-9]+|[a-zа-яё]{1,4}|[a-zа-яё0-9]*[0-9][a-zа-яё0-9]*)$'
        );

    /**
     * 1. Запрос целиком, подряд.
     *
     * ILIKE по каждому слову отбирает кандидатов по индексу (у размера «x»
     * стоит подстановкой — бывает и латинская, и русская); образец всей фразы
     * проверяем только на них.
     */
    RETURN QUERY
    SELECT o.order_id, 1100
    FROM public.orders o
    WHERE NOT EXISTS (
            SELECT 1 FROM unnest(words) AS w
            WHERE coalesce(o.search_text, '') NOT ILIKE '%' || translate(w, 'xх', '__') || '%'
              AND coalesce(o.items_text, '') NOT ILIKE '%' || translate(w, 'xх', '__') || '%'
        )
      AND (o.search_text ILIKE '%' || translate(anchor, 'xх', '__') || '%'
           OR o.items_text ILIKE '%' || translate(anchor, 'xх', '__') || '%')
      AND (lower(coalesce(o.search_text, '')) ~ phrase_re
           OR lower(coalesce(o.items_text, '')) ~ phrase_re)
    ORDER BY o.order_id DESC
    LIMIT max_rows;

    GET DIAGNOSTICS found_rows = ROW_COUNT;
    -- Обозначение нашлось подряд — это и есть ответ. Один кусок подряд и по
    -- отдельности — одно и то же, второй проход ничего не добавит.
    IF (found_rows > 0 AND designation) OR array_length(tokens, 1) = 1 OR found_rows >= max_rows THEN
        RETURN;
    END IF;

    /**
     * 2. Слова в любом порядке — ниже найденного подряд (его не повторяем).
     * Все слова нашлись — 1000; часть слов — по 10 за слово и по 10 за пару
     * соседних слов (доработка 103), но не меньше половины слов.
     */
    RETURN QUERY
    WITH
    full_match AS (
        SELECT o.order_id, 1000 AS rank
        FROM public.orders o
        WHERE NOT EXISTS (
                SELECT 1 FROM unnest(words) AS w
                WHERE coalesce(o.search_text, '') NOT ILIKE '%' || translate(w, 'xх', '__') || '%'
                  AND coalesce(o.items_text, '') NOT ILIKE '%' || translate(w, 'xх', '__') || '%'
            )
          AND (o.search_text ILIKE '%' || translate(anchor, 'xх', '__') || '%'
               OR o.items_text ILIKE '%' || translate(anchor, 'xх', '__') || '%')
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
            WHERE (o.search_text ILIKE '%' || translate(anchor, 'xх', '__') || '%'
                   OR o.items_text ILIKE '%' || translate(anchor, 'xх', '__') || '%')
              AND o.order_id NOT IN (SELECT f.order_id FROM full_match f)
            LIMIT partial_limit
        ) c0
        WHERE NOT (c0.s ~ phrase_re OR c0.i ~ phrase_re)
    ),
    partial_match AS (
        /**
         * Ранг — совпавшие слова плюс совпавшие пары соседних слов.
         * По одним словам «Страж-8 ЗМК Комфорт» обгонял искомый «СТРАЖ-5.1»;
         * пары «страж 5», «5 1» стоят подряд только у нужного (доработка 103).
         */
        SELECT c.order_id, m.matched * 10 + pr.hits * 10 AS rank
        FROM candidates c
        CROSS JOIN LATERAL (
            SELECT count(*)::int AS matched
            FROM unnest(word_res) AS r
            WHERE c.s ~ r OR c.i ~ r
        ) m
        CROSS JOIN LATERAL (
            SELECT ' ' || regexp_replace(c.s || ' ' || c.i, '[^a-zа-яё0-9]+', ' ', 'g') || ' ' AS flat
        ) n
        CROSS JOIN LATERAL (
            SELECT count(*)::int AS hits
            FROM unnest(pairs) AS p
            WHERE position(' ' || p || ' ' in n.flat) > 0
        ) pr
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
$function$
;

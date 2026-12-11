-- Поиск «к какому заказу привязан звонок» перестаёт перебирать все привязки.
--
-- ПОЧЕМУ. Запрос call_order_link по telphin_call_id стоил ~1,1 с и 235 тыс.
-- страниц памяти базы: telphin_call_id в представлении берётся из строки звонка
-- внутри LATERAL ... LIMIT 1, и фильтр по нему Postgres не может опустить внутрь —
-- он собирал представление целиком (~39 тыс. привязок) и только потом искал
-- нужный звонок. pg_stat_statements 15.10–10.12.2026: 31 тыс. таких запросов,
-- ~11 часов времени базы. Главные источники — вебхук статуса звонка Телфина и
-- окно «звонки» (/api/calls/alerts), которое опрашивают экраны менеджеров.
-- Пока база занята этим, вытесняется её кэш (256 МБ), и медленнее открываются
-- карточки и списки у менеджеров.
--
-- ЧТО СТАЛО. Новая колонка call_key = upper(call_order_matches.telphin_call_id).
-- Фильтр по ней уходит в индекс idx_call_order_matches_call_upper: тот же ответ
-- за ~0,1 мс (замер на боевой базе в транзакции с откатом, 10.12.2026).
-- Код ищет по звонку через lib/call-order-link.ts.
--
-- Аддитивно: колонка добавлена в конец, остальные колонки и строки те же.

CREATE OR REPLACE VIEW public.call_order_link AS
SELECT z.telphin_call_id,
    m.retailcrm_order_id::bigint AS order_id,
    z.started_at,
    z.duration_sec,
    z.direction,
    NULLIF(z.raw_payload ->> 'manager_id'::text, ''::text)::bigint AS manager_id,
        CASE
            WHEN m.match_type = ANY (ARRAY['okk_card'::text, 'manual'::text, 'okk_auto'::text]) THEN 'own'::text
            WHEN m.match_type = 'retailcrm'::text THEN 'crm'::text
            ELSE 'match'::text
        END AS source,
    m.match_type,
    m.explanation,
    call_answered(z.raw_payload, z.recording_url) AS answered,
    -- Ключ звонка для поиска «к какому заказу привязан звонок». См. шапку.
    upper(m.telphin_call_id) AS call_key
   FROM call_order_matches m
     CROSS JOIN LATERAL ( SELECT t.telphin_call_id,
            t.started_at,
            t.duration_sec,
            t.direction,
            t.raw_payload,
            t.recording_url
           FROM raw_telphin_calls t
          WHERE upper(t.telphin_call_id) = upper(m.telphin_call_id)
          ORDER BY (COALESCE(t.duration_sec, 0)) DESC, (t.recording_url IS NOT NULL) DESC
         LIMIT 1) z
  WHERE m.match_type <> 'ai_suggested'::text AND NOT (EXISTS ( SELECT 1
           FROM call_order_matches better
          WHERE upper(better.telphin_call_id) = upper(m.telphin_call_id) AND better.match_type <> 'ai_suggested'::text AND ((ROW(
                CASE better.match_type
                    WHEN 'okk_card'::text THEN 1
                    WHEN 'manual'::text THEN 2
                    WHEN 'okk_auto'::text THEN 3
                    WHEN 'retailcrm'::text THEN 4
                    ELSE 9
                END, ( SELECT - EXTRACT(epoch FROM better.matched_at)), better.match_id) < ROW(
                CASE m.match_type
                    WHEN 'okk_card'::text THEN 1
                    WHEN 'manual'::text THEN 2
                    WHEN 'okk_auto'::text THEN 3
                    WHEN 'retailcrm'::text THEN 4
                    ELSE 9
                END, ( SELECT - EXTRACT(epoch FROM m.matched_at)), m.match_id)))));

COMMENT ON VIEW public.call_order_link IS
    'Звонки, привязанные к заказам: одна привязка на звонок. Фильтр по order_id и по call_key уходит в индекс.';

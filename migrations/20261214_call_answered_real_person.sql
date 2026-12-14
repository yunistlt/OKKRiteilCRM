-- «Дозвонились» у входящего — только если трубку снял телефон сотрудника.
--
-- Было (20261105_client_touch_sees_own_calls): отвеченным считался звонок, у
-- которого ЛЮБАЯ нога в отчёте Телфина длилась дольше нуля. У входящего через
-- очередь длятся и ноги самой АТС: очередь (*002, тип queue), голосовое меню
-- (*099, ivr), служебная линия (*000) и автоответчик (result = voicemail).
-- Поэтому звонок, где клиент 3 минуты ждал в очереди и наговорил голосовое
-- сообщение, карточка клиента показывала как разговор «3 мин 25 с»
-- (ООО РеКорд, 24.11.2026), а пропущенным его не считал никто.
--
-- Стало: у входящего (`raw_payload.flow = 'in'`) разговор — это запись, либо
-- нога телефона сотрудника (тип phone, на внутренний добавочный — в
-- `to_username` есть «*»), отвеченная и с длительностью больше нуля. Ноги
-- служебной линии *000 идут на номер клиента и под условие не попадают.
--
-- Проверено по базе:
-- - декабрь 2026: 89 входящих перестают считаться разговором — все очередь,
--   меню или автоответчик, ни одного ответа сотрудника;
-- - 10–20.08.2026, когда переадресованные разговоры ещё не писались: из 220
--   «отвеченных» 34 перестают быть отвеченными, все без ответа сотрудника
--   (три длинных — ожидание в очереди и автоответчик); новых отвеченных 0.
--
-- Исходящие и звонки без `flow` — по-прежнему, правило не меняется.
-- Сигнатура та же, вызывающие представления и функции не трогаем.

CREATE OR REPLACE FUNCTION public.call_answered(p_payload jsonb, p_recording text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $function$
    SELECT p_recording IS NOT NULL
        OR CASE
               WHEN p_payload->>'flow' = 'in' THEN EXISTS (
                   SELECT 1
                     FROM jsonb_array_elements(coalesce(p_payload->'cdr', '[]'::jsonb)) c
                    WHERE c.value->>'extension_type' = 'phone'
                      AND c.value->>'result' = 'answered'
                      AND coalesce((c.value->>'duration')::integer, 0) > 0
                      AND c.value->>'flow' IN ('in', 'transfer')
                      AND c.value->>'to_username' LIKE '%*%'
               )
               ELSE EXISTS (
                   SELECT 1
                     FROM jsonb_array_elements(coalesce(p_payload->'cdr', '[]'::jsonb)) c
                    WHERE coalesce((c.value->>'duration')::integer, 0) > 0
               )
           END;
$function$;

GRANT EXECUTE ON FUNCTION public.call_answered(jsonb, text) TO service_role;

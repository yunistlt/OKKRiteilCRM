-- Звонок с записью не может оставаться «недозвоном».
--
-- Что было. Звонок приходит от Телфина в два захода: сначала сам факт звонка (ног и
-- записи ещё нет), потом — запись. На первом заходе lib/telphin-call-outcome.ts честно
-- по тем данным ставил transcription_status = 'no_answer' («соединения не было»). Когда
-- через минуту приезжала запись, статус оставался 'no_answer': его никто не пересматривал,
-- а сервер расшифровки (claim_calls_for_external_stt) берёт только pending / ready / failed.
-- Итог: с 12.10.2026 около 1 500 настоящих разговоров с записью не расшифрованы, а в
-- статистике менеджеров они выглядели как недозвоны (у Гордеевой 11.12 — все 6 за утро).
--
-- Правило. 'no_answer' и 'no_recording' — вывод «расшифровать нечего». Появилась запись —
-- вывод неверен, звонок снова ждёт расшифровки. Правило в базе, а не в коде: запись
-- приезжает разными путями (вебхук, поллер, ручной синк), и каждый из них его соблюдёт.
--
-- Нагрузка: триггер строковый, срабатывает только на запись строки звонка (≈ сотни в день),
-- без запросов к другим таблицам.

CREATE OR REPLACE FUNCTION raw_telphin_calls_reopen_on_recording()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.recording_url IS NOT NULL
       AND NEW.transcript IS NULL
       AND NEW.transcription_status IN ('no_answer', 'no_recording') THEN
        NEW.transcription_status := 'pending';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_raw_telphin_calls_reopen_on_recording ON raw_telphin_calls;
CREATE TRIGGER trg_raw_telphin_calls_reopen_on_recording
    BEFORE INSERT OR UPDATE OF recording_url, transcription_status ON raw_telphin_calls
    FOR EACH ROW
    EXECUTE FUNCTION raw_telphin_calls_reopen_on_recording();

-- Уже застрявшие звонки возвращает в очередь scripts/reopen-recorded-no-answer-calls.ts
-- (порциями: у базы слабый диск).

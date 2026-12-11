-- Индекс очереди расшифровки.
--
-- Воркер сервера расшифровки спрашивает /api/stt/claim каждые 4 секунды (15 раз в минуту),
-- и claim_calls_for_external_stt каждый раз читал всю таблицу raw_telphin_calls целиком:
-- 1,25 с и ≈12 900 страниц с диска (~100 МБ) на один запрос (замер 11.12.2026). У базы слабый
-- диск. В очереди же — только звонки с записью и без текста, их сотни-тысяча.
-- Частичный индекс держит только их: запрос читает очередь, а не всю историю звонков.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_raw_telphin_calls_stt_queue
    ON raw_telphin_calls (started_at DESC)
    WHERE recording_url IS NOT NULL AND transcript IS NULL;

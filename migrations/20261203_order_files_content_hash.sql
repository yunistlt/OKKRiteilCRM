-- Новая версия файла с тем же именем и размером ложится в заказ (доработка 100).
--
-- Ирина Гордеева 01.12.2026, заказ 900547: клиент трижды присылал
-- «Спец 2 к Дог №4435ШС от 01.11.xls» (16.11, 17.11, 01.12) — каждый раз
-- исправленную, но размер у xls после правок остался тем же, 46 592 байта.
-- Повтором считалось «то же имя и тот же размер», поэтому в заказе осталась
-- только версия от 16.11, а свежую 01.12 не найти.
--
-- Теперь повтор — это то же имя, размер И содержимое. Контрольную сумму
-- пишут только вложения писем (lib/email/attachments.ts); у всех остальных
-- писателей колонка пустая, и для них правило прежнее: имя + размер.
--
-- Аддитивно. Колонка с постоянным значением по умолчанию добавляется без
-- перезаписи таблицы. Индексы — CONCURRENTLY: таблицу не блокируем.
-- CONCURRENTLY не работает внутри транзакции — выполнять ПО ОДНОМУ оператору.

ALTER TABLE public.order_files
    ADD COLUMN IF NOT EXISTS content_sha256 text NOT NULL DEFAULT '';

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS order_files_no_dupes_v2_idx
    ON public.order_files (order_number, file_name, size_bytes, content_sha256)
    WHERE deleted_at IS NULL AND archived_at IS NULL AND order_number IS NOT NULL;

DROP INDEX CONCURRENTLY IF EXISTS public.order_files_no_dupes_idx;

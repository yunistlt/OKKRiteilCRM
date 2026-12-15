-- Отметки «письмо открыто» и «смотрел каталог» у писем клиентам (владелец 15.12.2026).
-- Только новые колонки с умолчаниями: старый код их не видит.
ALTER TABLE order_email_sends
    ADD COLUMN IF NOT EXISTS tracked boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS opened_at timestamptz,
    ADD COLUMN IF NOT EXISTS catalog_at timestamptz;
ALTER TABLE client_email_sends
    ADD COLUMN IF NOT EXISTS tracked boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS opened_at timestamptz,
    ADD COLUMN IF NOT EXISTS catalog_at timestamptz;

COMMENT ON COLUMN order_email_sends.tracked IS 'В письме стоит отметка об открытии; false — письмо ушло без неё';
COMMENT ON COLUMN client_email_sends.tracked IS 'В письме стоит отметка об открытии; false — письмо ушло без неё';

-- Отметку ищем по message_id: без индекса каждое открытие читало бы всю таблицу.
CREATE INDEX IF NOT EXISTS idx_order_email_sends_tracked ON order_email_sends (message_id) WHERE tracked;
CREATE INDEX IF NOT EXISTS idx_client_email_sends_tracked ON client_email_sends (message_id) WHERE tracked;

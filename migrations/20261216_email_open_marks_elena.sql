-- Отметки «письмо открыто» — и в письмах Елены посетителям сайта («во все письма», владелец 15.12.2026).
-- Номер письма здесь — id самой записи, поэтому отдельный индекс не нужен.
ALTER TABLE lead_reminders
    ADD COLUMN IF NOT EXISTS tracked boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS opened_at timestamptz,
    ADD COLUMN IF NOT EXISTS catalog_at timestamptz;
ALTER TABLE widget_wishlist_requests
    ADD COLUMN IF NOT EXISTS tracked boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS opened_at timestamptz,
    ADD COLUMN IF NOT EXISTS catalog_at timestamptz;

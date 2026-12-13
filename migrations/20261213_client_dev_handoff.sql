-- ============================================================================
-- «Передать в работу»: разбуженный клиент развития уходит менеджеру ОП.
--
-- Решение владельца 13.12.2026 (мотивация): менеджер развития сделку до оплаты
-- не ведёт — передаёт менеджеру ОП. Ему платят за переданную заявку, если:
--   1) клиент назвал конкретную потребность (товар или категорию);
--   2) карточка заказа заполнена этой продукцией;
--   3) менеджер ОП принял заявку в работу (отклонённая как пустая — нет);
--   4) спорное отклонение разбирает ИИ-РОП (арбитр), итог виден владельцу.
-- И за продажу по такой заявке — заказ дошёл до производства.
--
-- Строка client_dev_handoffs — это и есть атрибуция заказа на менеджера
-- развития: кто разбудил, кому отдал, когда принято. Зарплата считает по ней.
-- ============================================================================

ALTER TABLE public.client_dev_handoffs
    ADD COLUMN IF NOT EXISTS order_number   TEXT,
    ADD COLUMN IF NOT EXISTS need           TEXT,
    -- handed — передана, ждёт решения; accepted — принята; rejected — отклонена;
    -- disputed — менеджер развития оспорил отклонение, ждёт арбитра.
    ADD COLUMN IF NOT EXISTS state          TEXT NOT NULL DEFAULT 'handed',
    ADD COLUMN IF NOT EXISTS decided_at     TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS decided_by     JSONB,
    ADD COLUMN IF NOT EXISTS reject_reason  TEXT,
    ADD COLUMN IF NOT EXISTS disputed_at    TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS dispute_note   TEXT,
    -- Итог арбитра: accepted / rejected и почему.
    ADD COLUMN IF NOT EXISTS arbiter_verdict TEXT,
    ADD COLUMN IF NOT EXISTS arbiter_reason  TEXT,
    ADD COLUMN IF NOT EXISTS arbitrated_at   TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_dev_handoffs_state_check') THEN
        ALTER TABLE public.client_dev_handoffs ADD CONSTRAINT client_dev_handoffs_state_check
            CHECK (state IN ('handed', 'accepted', 'rejected', 'disputed'));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS client_dev_handoffs_order_uniq ON public.client_dev_handoffs (order_id);
CREATE INDEX IF NOT EXISTS client_dev_handoffs_to_idx ON public.client_dev_handoffs (to_manager_id, state);

INSERT INTO public.sales_rop_settings (key, value, comment) VALUES
    ('client_dev_handoff_cooldown_days', '30',
     'Менеджер по развитию клиентов: одна переданная заявка на клиента за столько дней (защита от повторной передачи), дн.')
ON CONFLICT (key) DO NOTHING;

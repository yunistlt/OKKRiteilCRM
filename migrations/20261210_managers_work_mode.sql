-- Формат работы менеджера (решение владельца 10.12.2026), пофамильно:
--   orders_list — «Работа по Списку заказов»: как было, менеджер сам выбирает заказ;
--   my_day      — «Работа по Моему дню»: план дня → одна карточка заказа → «Дальше».
-- Аддитивно: по умолчанию у всех прежний формат.
ALTER TABLE public.managers
    ADD COLUMN IF NOT EXISTS work_mode text NOT NULL DEFAULT 'orders_list';

DO $$ BEGIN
    ALTER TABLE public.managers
        ADD CONSTRAINT managers_work_mode_check CHECK (work_mode IN ('orders_list', 'my_day'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN public.managers.work_mode IS
    'Формат работы: orders_list — «Работа по Списку заказов», my_day — «Работа по Моему дню».';

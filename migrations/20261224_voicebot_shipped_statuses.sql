-- Василиса, 24.12.2026: заказ уже отгружен, а новая сделка в работе — звонок менеджеру, не логисту.
-- Только строка настройки; новых таблиц и колонок нет. Уже заданное человеком не трогаем.
INSERT INTO public.sales_rop_settings (key, value) VALUES
    ('voicebot_shipped_statuses', 'otgruzen')
ON CONFLICT (key) DO NOTHING;

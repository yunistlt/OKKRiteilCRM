-- Василиса: кому писать в ЦехУспех, если соединить со специалистом не вышло, и их часы (МСК).
-- Только строки настроек; новых таблиц и колонок нет. Уже заданное человеком не трогаем.
INSERT INTO public.sales_rop_settings (key, value) VALUES
    ('voicebot_shipping_chat', 'Отгрузки'),
    ('voicebot_complaint_chat', 'Берсудская'),
    ('voicebot_specialist_hours', '8-17')
ON CONFLICT (key) DO NOTHING;

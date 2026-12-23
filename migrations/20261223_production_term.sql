-- Ориентир срока нового заказа для Василисы (владелец 23.12.2026): загрузка ЦехУспеха / средняя отгрузка за 3 месяца, раз в неделю.
-- Выключено, пока владелец не включит в Настройках ИИ-РОП.
INSERT INTO public.sales_rop_settings (key, value) VALUES
    ('voicebot_inbound_production_term', 'false'),
    ('production_term_statuses', 'Новый, В производстве, Проектирование КД')
ON CONFLICT (key) DO NOTHING;

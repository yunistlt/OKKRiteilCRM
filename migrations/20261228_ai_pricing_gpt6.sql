-- Цены новых моделей OpenAI: без них расход пишется нулём (lib/ai-usage.ts).
-- Источник: developers.openai.com/api/docs/pricing, 28.12.2026 (Standard, за 1 млн токенов).
-- Только добавляет строки; накатывать ДО выкатки кода. Старые тарифы остаются для истории.
INSERT INTO ai_model_pricing (model, input_per_1m, cached_input_per_1m, output_per_1m, note)
VALUES
    ('gpt-6-luna',    0.10, 0.01, 0.50, 'OpenAI GPT-6 Luna — массовые задачи'),
    ('gpt-6.1-terra', 1.00, 0.05, 5.00, 'OpenAI GPT-6.1 Terra — где важна точность')
ON CONFLICT (model) DO NOTHING;

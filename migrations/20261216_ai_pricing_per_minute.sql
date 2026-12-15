-- Живой голос OpenAI (GPT-Live) стоит денег за минуту разговора, а не за токены.
-- Цена — с developers.openai.com/api/docs/pricing, 15.12.2026: 0,05 $ за минуту.
ALTER TABLE ai_model_pricing ADD COLUMN IF NOT EXISTS per_minute_usd numeric NOT NULL DEFAULT 0;

INSERT INTO ai_model_pricing (model, per_minute_usd, note)
VALUES ('gpt-live-1.1', 0.05, 'OpenAI GPT-Live 1.1 — голос Василисы, цена за минуту')
ON CONFLICT (model) DO NOTHING;

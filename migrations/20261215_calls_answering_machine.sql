-- Итог определения «автоответчик или человек» после расшифровки звонка.
-- Код пишет эти поля с января, но миграция 20260107 на боевую базу не попала, и ответ ИИ
-- терялся: lib/transcribe.ts молча повторял запись без них. Вместе с ними не сохранялись
-- и отметки «расшифровка не удалась»: запись целиком отклонялась из-за незнакомой колонки.
SET lock_timeout = '3s';
ALTER TABLE public.raw_telphin_calls
    ADD COLUMN IF NOT EXISTS is_answering_machine boolean,
    ADD COLUMN IF NOT EXISTS am_detection_result jsonb;
COMMENT ON COLUMN public.raw_telphin_calls.is_answering_machine IS
    'Ответил автоответчик или оператор связи, а не человек. Пусто — не определяли.';
COMMENT ON COLUMN public.raw_telphin_calls.am_detection_result IS
    'Почему так решено, либо причина, по которой расшифровка не удалась.';

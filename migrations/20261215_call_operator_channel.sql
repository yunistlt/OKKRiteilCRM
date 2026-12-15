-- Канал стереозаписи, в котором сотрудник опознан по словам («ЗМК», «Василиса»).
-- Пусто — по словам не ясно или звонок не исходящий. По этим звонкам решаем роли
-- там, где наших слов нет: канал зависит от аппарата добавочного (lib/stereo-roles.ts).
SET lock_timeout = '3s';
ALTER TABLE public.raw_telphin_calls ADD COLUMN IF NOT EXISTS operator_channel smallint;
COMMENT ON COLUMN public.raw_telphin_calls.operator_channel IS
    'Канал стереозаписи (0 или 1), где сотрудник опознан по словам. Только исходящие; пусто — по словам не ясно.';

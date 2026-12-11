-- Заказ, который менеджер указал в окне звонка, пока разговор ещё идёт.
--
-- Жалоба 11.12.2026: «во время входящего звонка не привязывает номер заказа из
-- плашки». Привязка звонка к заказу (`call_order_matches`) ссылается внешним
-- ключом на `raw_telphin_calls`, а строка там появляется только после
-- разговора. Пока звонок идёт, записать привязку некуда — выбор терялся.
--
-- Здесь выбор лежит до тех пор, пока звонок не придёт в `raw_telphin_calls`;
-- тогда разбор звонка (call_match) переносит его в `call_order_matches`
-- способом `manual` и ставит `applied_at`.
--
-- Аддитивно: новая таблица, ничего существующего не меняется.

CREATE TABLE IF NOT EXISTS public.call_order_choices (
    telphin_call_id text PRIMARY KEY,
    order_id bigint NOT NULL,
    chosen_by text,
    chosen_at timestamptz NOT NULL DEFAULT now(),
    applied_at timestamptz
);

-- Разбор звонка ищет невыполненный выбор по идентификатору звонка — это PK.
-- Служебной выборки «всё невыполненное» нет, отдельный индекс не нужен.

ALTER TABLE public.call_order_choices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.call_order_choices FROM anon, authenticated;

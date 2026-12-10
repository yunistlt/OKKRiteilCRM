-- «Мой день → что делать сейчас»: журнал действий менеджера по карточке.
--
-- Звонки, письма, комментарии и смены статуса уже лежат в своих таблицах —
-- здесь только то, чего больше нигде нет: прочитан ли план дня, какой заказ
-- взят в работу, недозвон, «не могу сейчас» с причиной, нужен ли документ.
--
-- preview = true — проверка руководителем «глазами менеджера»: такие строки
-- видны только в режиме проверки и на день менеджера не влияют.
-- Аддитивная миграция: новая таблица, старое не трогаем.

CREATE TABLE IF NOT EXISTS public.sales_rop_now_event (
    id          bigserial PRIMARY KEY,
    manager_id  integer     NOT NULL,
    plan_date   date        NOT NULL,
    order_id    bigint,
    kind        text        NOT NULL,
    payload     jsonb       NOT NULL DEFAULT '{}'::jsonb,
    preview     boolean     NOT NULL DEFAULT false,
    created_by  text,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sales_rop_now_event_day
    ON public.sales_rop_now_event (manager_id, plan_date, preview);

COMMENT ON TABLE public.sales_rop_now_event IS
    'Мой день: действия менеджера по карточке «сейчас» — план прочитан, взят заказ, недозвон, не могу сейчас, нужен документ.';

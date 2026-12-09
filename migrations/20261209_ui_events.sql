-- СОГЛАСОВАНО (Андрей, 09.12.2026): «Новую таблицу, да, конечно, создавай».
--
-- Журнал действий пользователей в интерфейсе ОКК: переходы, клики, «злые» и
-- «мёртвые» клики, брошенные формы, ошибки экрана. Нужен, чтобы видеть, где
-- люди спотыкаются и какие клики лишние (экран /settings/ui-events).
--
-- Решение владельца 09.12.2026: свой журнал, без внешних счётчиков; пишем всех.
-- Значения полей ввода НЕ пишем — только подпись элемента.
--
-- Аддитивно: только новая таблица и индексы.

create table if not exists public.ui_events (
    id          bigserial primary key,
    created_at  timestamptz not null default now(),   -- когда записали на сервере
    occurred_at timestamptz not null,                  -- когда случилось в браузере
    user_id     text,                                  -- users.id (uuid строкой)
    user_role   text,
    session_id  text not null,                         -- вкладка: один заход в систему
    path        text not null,                         -- маршрут без query, id заменены на [id]
    event       text not null,                         -- page_view | click | rage_click | dead_click | form_abandon | error | api_error
    target      text,                                  -- подпись элемента (кнопка, ссылка, поле)
    duration_ms integer,                               -- для page_view: сколько пробыл на экране
    details     jsonb
);

create index if not exists ui_events_occurred_at_idx on public.ui_events (occurred_at);
create index if not exists ui_events_event_occurred_idx on public.ui_events (event, occurred_at);
create index if not exists ui_events_user_occurred_idx on public.ui_events (user_id, occurred_at);

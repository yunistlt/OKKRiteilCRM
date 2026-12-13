-- Неотвеченный входящий звонок → задача «перезвонить» в плане дня.
-- ТЗ владельца 13.12.2026 (docs/sales-rop/MISSED_CALLS_TZ.md).
-- Только добавляет: новые таблицы и значения настроек по умолчанию.

-- Задача дозвона: один номер — одна открытая задача.
create table if not exists missed_call_tasks (
    id bigserial primary key,
    -- Последние 10 цифр номера: ключ, не зависящий от «8» / «+7» и скобок.
    phone_key text not null,
    phone text not null,
    first_call_id text not null,
    first_missed_at timestamptz not null,
    last_missed_at timestamptz not null,
    missed_count integer not null default 1,
    manager_id integer,
    -- Как выбран менеджер — человеческими словами, для разбора.
    manager_reason text,
    order_id bigint,
    order_number text,
    -- Заявку завели по этому звонку (номер был новый).
    order_created boolean not null default false,
    client_known boolean not null default false,
    -- open — в дозвоне; talked — поговорили; gave_up — попытки кончились;
    -- skipped — задача не нужна (автообзвон, перезвонили сразу).
    state text not null default 'open',
    close_reason text,
    closed_at timestamptz,
    closed_by_call_id text,
    -- Попытки дозвона: исходящие без ответа после пропущенного.
    attempts integer not null default 0,
    last_attempt_at timestamptz,
    -- Когда звонить: до этого времени задача ждёт.
    next_attempt_at timestamptz,
    -- Первый перезвон менеджера — для среднего времени до перезвона.
    first_callback_at timestamptz,
    notified_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create unique index if not exists missed_call_tasks_one_open
    on missed_call_tasks (phone_key) where state = 'open';
create index if not exists missed_call_tasks_manager_open
    on missed_call_tasks (manager_id) where state = 'open';
create index if not exists missed_call_tasks_first_missed
    on missed_call_tasks (first_missed_at);
create index if not exists missed_call_tasks_closed
    on missed_call_tasks (closed_at) where closed_at is not null;

-- Журнал разобранных звонков: каждый пропущенный разбирается один раз,
-- сколько бы раз подкачка его ни присылала.
create table if not exists missed_call_seen (
    telphin_call_id text primary key,
    phone_key text,
    started_at timestamptz,
    task_id bigint,
    -- task — завели задачу; bump — добавили попытку к открытой;
    -- skip — отсеяли (причина в reason).
    decision text not null,
    reason text,
    created_at timestamptz not null default now()
);

create index if not exists missed_call_seen_started on missed_call_seen (started_at);

-- Настройки по умолчанию (раздел ИИ-РОП → «Пропущенные звонки»).
insert into sales_rop_settings (key, value, comment) values
    ('missed_call_enabled', 'true', 'Неотвеченный входящий — задача «перезвонить» в план дня'),
    ('missed_call_retry_steps', '15,120,утро', 'Шаги дозвона после первой попытки: минуты или «утро»'),
    ('missed_call_grace_seconds', '60', 'Ждать перед задачей: человек мог перезвонить сам'),
    ('missed_call_autodial_prefix', '8', 'Совпадают первые N цифр из 10 — номера «соседние»'),
    ('missed_call_autodial_window_minutes', '240', 'В каком окне искать соседние номера'),
    ('missed_call_ignore_phones', '', 'Номера, по которым задачу не ставим: спам, поставщики, перевозчики')
on conflict (key) do nothing;

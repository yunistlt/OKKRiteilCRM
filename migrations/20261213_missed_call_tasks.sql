-- Неотвеченный входящий звонок → задача «перезвонить» в плане дня.
-- ТЗ владельца 13.12.2026 (docs/sales-rop/MISSED_CALLS_TZ.md).
-- Только добавляет значения настроек по умолчанию.

-- Своих таблиц нет (закон владельца 13.12.2026: новые таблицы — только с
-- согласования). Задачи и разбор звонков — события в журнале «Моего дня»
-- sales_rop_now_event (виды missed_seen / missed_task / missed_close),
-- см. lib/sales-rop/missed-calls.ts.

-- Настройки по умолчанию (раздел ИИ-РОП → «Пропущенные звонки»).
insert into sales_rop_settings (key, value, comment) values
    ('missed_call_enabled', 'true', 'Неотвеченный входящий — задача «перезвонить» в план дня'),
    ('missed_call_retry_steps', '15,120,утро', 'Шаги дозвона после первой попытки: минуты или «утро»'),
    ('missed_call_grace_seconds', '60', 'Ждать перед задачей: человек мог перезвонить сам'),
    ('missed_call_autodial_prefix', '8', 'Совпадают первые N цифр из 10 — номера «соседние»'),
    ('missed_call_autodial_window_minutes', '240', 'В каком окне искать соседние номера'),
    ('missed_call_ignore_phones', '', 'Номера, по которым задачу не ставим: спам, поставщики, перевозчики')
on conflict (key) do nothing;

-- Удаление четырёх таблиц, заведённых 13.12.2026 без согласования с владельцем
-- (закон: новые таблицы — только с согласования, база и так большая).
-- Данные переехали в существующие таблицы:
--   client_dev_assignments → client_history_log (история карточки клиента);
--   client_dev_handoffs    → order_history_log, поле dev_handoff (история заказа);
--   missed_call_tasks / missed_call_seen → sales_rop_now_event, виды
--     missed_task / missed_close / missed_seen (журнал «Моего дня»).
-- Накатывать ТОЛЬКО после выкатки кода, который их больше не читает.
-- На момент удаления все четыре таблицы были пустыми.
DROP TABLE IF EXISTS public.missed_call_seen;
DROP TABLE IF EXISTS public.missed_call_tasks;
DROP TABLE IF EXISTS public.client_dev_handoffs;
DROP TABLE IF EXISTS public.client_dev_assignments;

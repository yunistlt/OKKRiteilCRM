-- Добавочный 108 — Василисы (Андрей 16.12.2026): с него звонит голосовой помощник.
-- Раньше он числился за Теренковым и «Системным администратором», и звонки
-- Василисы в ОКК подписывались Андреем. Запись неактивная: в списках сотрудников,
-- раздаче заявок и зарплате Василисы нет, имя видно только у звонков.
BEGIN;
UPDATE managers SET telphin_extension = NULL WHERE id IN (102, 999) AND telphin_extension = '108';
INSERT INTO managers (id, first_name, last_name, active, telphin_extension)
VALUES (998, 'Василиса', NULL, false, '108')
ON CONFLICT (id) DO NOTHING;
COMMIT;

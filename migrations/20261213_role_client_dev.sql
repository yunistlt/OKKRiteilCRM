-- ============================================================================
-- Роль «Менеджер по развитию клиентов» (client_dev).
--
-- Решение владельца 13.12.2026: Ярослав переходит в отдел продаж и работает
-- только с клиентами развития — покупали, потом замолчали. Новые заявки ему не
-- попадают ни в каком случае; это держит код (lib/sales-roles.ts), а не
-- отсутствие в пуле распределения.
--
-- Роль живёт в трёх местах, держим их в согласии:
--   1) перечисление app_role (access_role_capabilities, profiles, приглашения);
--   2) CHECK на users.role — там роль лежит текстом;
--   3) код: AppRole, lib/rbac.ts, lib/access-control.ts.
--
-- ALTER TYPE ... ADD VALUE нельзя использовать в той же транзакции, где
-- значение добавлено, поэтому права роли — отдельной миграцией
-- 20261213_role_client_dev_access.sql.
-- ============================================================================

ALTER TYPE public.app_role ADD VALUE IF NOT EXISTS 'client_dev';

ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE public.users ADD CONSTRAINT users_role_check CHECK (
    role = ANY (ARRAY[
        'admin'::text, 'manager'::text, 'okk'::text, 'rop'::text,
        'jurist'::text, 'demo'::text, 'logistics'::text, 'logistics_view'::text,
        'buhgalter'::text, 'client_dev'::text
    ])
);

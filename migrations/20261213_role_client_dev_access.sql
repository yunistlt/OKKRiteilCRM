-- ============================================================================
-- Права роли «Менеджер по развитию клиентов» — как у менеджера ОП.
--
-- Правила маршрутов в коде (lib/rbac.ts) роль получает автоматически везде,
-- где открыт менеджер. Но строки access_route_rules в базе перебивают код,
-- поэтому в каждую строку, где есть manager, дописываем client_dev — иначе
-- страница откроется по коду, а её API закроет строка базы.
--
-- Бизнес-права (access_role_capabilities) — копия строки менеджера: видит
-- только своё, без настроек и управления людьми.
-- ============================================================================

UPDATE public.access_route_rules
   SET allowed_roles = array_append(allowed_roles, 'client_dev'::public.app_role)
 WHERE 'manager'::public.app_role = ANY (allowed_roles)
   AND NOT ('client_dev'::public.app_role = ANY (allowed_roles));

INSERT INTO public.access_role_capabilities
    (role, data_scope, edit_scope, can_view_analytics, can_view_audit, can_view_settings,
     can_manage_users, can_run_bulk_operations, can_view_salary)
SELECT 'client_dev'::public.app_role, data_scope, edit_scope, can_view_analytics, can_view_audit,
       false, false, false, can_view_salary
  FROM public.access_role_capabilities
 WHERE role = 'manager'
ON CONFLICT (role) DO NOTHING;

-- Чтение строк под токеном пользователя (RLS): свои строки видит не только
-- менеджер ОП, но и менеджер по развитию клиентов.
CREATE OR REPLACE FUNCTION public.can_access_manager_row(target_manager_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE
AS $function$
    SELECT
        public.has_full_order_access()
        OR (
            public.jwt_role() IN ('manager'::public.app_role, 'client_dev'::public.app_role)
            AND public.jwt_retail_crm_manager_id() IS NOT NULL
            AND target_manager_id IS NOT NULL
            AND public.jwt_retail_crm_manager_id() = target_manager_id
        )
$function$;

-- Обязательное прочтение (разбор дня, регламенты) — и ему тоже.
UPDATE public.sales_rop_settings
   SET value = value || ',client_dev'
 WHERE key = 'read_gate_roles'
   AND value ~ '(^|,)\s*manager\s*(,|$)'
   AND value !~ 'client_dev';

-- Пул распределения новых заявок: менеджера по развитию клиентов туда не
-- добавить ни интерфейсом, ни руками в базе (решение владельца 13.12.2026).
-- Распределение и само его отбрасывает (lib/client-dev-managers.ts) — это
-- второй замок.
CREATE OR REPLACE FUNCTION public.email_intake_pool_reject_client_dev()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.users u
         WHERE u.role = 'client_dev' AND u.retail_crm_manager_id = NEW.manager_id
        UNION ALL
        SELECT 1 FROM public.profiles p
         WHERE p.role = 'client_dev' AND p.retail_crm_manager_id = NEW.manager_id
    ) THEN
        RAISE EXCEPTION 'Менеджеру по развитию клиентов новые заявки не назначаются — в пул распределения его не добавить';
    END IF;
    RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS email_intake_pool_reject_client_dev ON public.email_intake_pool;
CREATE TRIGGER email_intake_pool_reject_client_dev
    BEFORE INSERT OR UPDATE ON public.email_intake_pool
    FOR EACH ROW EXECUTE FUNCTION public.email_intake_pool_reject_client_dev();

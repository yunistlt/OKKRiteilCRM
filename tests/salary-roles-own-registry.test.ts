/**
 * Роль в зарплате — только из нашего реестра, группы RetailCRM не участвуют.
 *
 * 06.10.2026: группа менеджеров в RetailCRM стала «tes», схемы называются
 * «menedzhery» — в расчёт не попадал никто. 13.12.2026 владелец: «с ритейлом
 * не связаны, у нас есть свои роли в ОКК» — запасной путь через группы убран.
 */
import { describe, it, expect, vi } from 'vitest';

const tables: Record<string, any[]> = {
    salary_scheme: [
        { code: 'menedzhery', name: 'Менеджеры ОП', effective_from: '2026-05-01', participant_kind: 'manager', archived_at: null },
        { code: 'inzh_1', name: 'Инженер', effective_from: '2026-05-01', participant_kind: 'engineer', archived_at: null },
        { code: 'old', name: 'Старая', effective_from: '2026-05-01', participant_kind: 'manager', archived_at: '2026-06-01' },
    ],
    managers: [
        { id: 98, first_name: 'Евгения', last_name: 'Матвеева', active: true, raw_data: { groups: [{ code: 'tes' }] } },
        // Группа в CRM совпадает со схемой, но в нашем реестре его нет — роли нет.
        { id: 7, first_name: 'Старый', last_name: 'Менеджер', active: true, raw_data: { groups: [{ code: 'menedzhery' }] } },
    ],
    salary_manager_comp: [{ manager_id: 98, scheme_code: 'menedzhery', effective_from: '2026-05-01' }],
};

vi.mock('@/utils/supabase', () => {
    const build = (name: string) => {
        const q: any = {
            select: () => q, lte: () => q, eq: () => q, in: () => q, order: () => q,
            then: (res: any) => res({ data: tables[name] ?? [], error: null }),
        };
        return q;
    };
    return { supabase: { from: (name: string) => build(name) } };
});

describe('роль менеджера в зарплате', () => {
    it('берётся из нашего реестра, даже когда группа в CRM другая', async () => {
        const { resolveManagerRoles } = await import('../lib/salary/roles');
        const roles = await resolveManagerRoles('2026-09-01');
        expect(roles.find((r) => r.managerId === 98)?.resolved).toBe('menedzhery');
    });

    it('без записи в реестре роли нет — группа RetailCRM не подставляется', async () => {
        const { resolveManagerRoles } = await import('../lib/salary/roles');
        const roles = await resolveManagerRoles('2026-09-01');
        expect(roles.find((r) => r.managerId === 7)?.resolved).toBeNull();
    });

    it('на выбор — только действующие роли менеджеров', async () => {
        const { listManagerSchemeOptions } = await import('../lib/salary/roles');
        expect(await listManagerSchemeOptions('2026-09-01')).toEqual([{ code: 'menedzhery', name: 'Менеджеры ОП' }]);
    });

    it('справочник для новой роли — роли ОКК, а не группы RetailCRM', async () => {
        const { listOkkRoles } = await import('../lib/salary/roles');
        const list = listOkkRoles();
        expect(list.find((r) => r.code === 'client_dev')?.name).toBe('Менеджер по развитию клиентов');
        expect(list.some((r) => r.code === 'tes')).toBe(false);
    });
});

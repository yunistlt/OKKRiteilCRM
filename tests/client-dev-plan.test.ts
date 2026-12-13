import { describe, it, expect, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

const { applyClientDevPlan, buildClientDevTasks, clientDevReason } = await import('@/lib/sales-rop/client-dev-plan');
const { canAccessPath, getDefaultPathForRole } = await import('@/lib/rbac');

const row = (over: Record<string, unknown> = {}) => ({
    client_key: '7710140679',
    client_name: 'ООО «Ромашка»',
    manager_id: 139,
    sphere_name: 'Лаборатории',
    orders_count: 3,
    total_summ: 1_250_000,
    days_since: 420,
    own_categories: ['Сушильные шкафы', 'Прочее'],
    suggest_categories: ['Муфельные печи', 'Вытяжные шкафы'],
    last_order_id: 501,
    last_order_number: '33341',
    ...over,
});

describe('задача развития: что брал, что предложить, открытый вопрос', () => {
    it('в тексте покупки, соседние категории и «что ещё изготовить»', () => {
        const text = clientDevReason(row() as any);
        expect(text).toContain('3 покупки');
        expect(text).toMatch(/1\s250\s000 ₽/);
        expect(text).toContain('Берёт: Сушильные шкафы');
        expect(text).not.toContain('Прочее');
        expect(text).toContain('Муфельные печи');
        expect(text).toContain('что ещё вам изготовить');
    });

    it('без истории категорий — отсылает к прошлым заказам, вопрос остаётся', () => {
        const text = clientDevReason(row({ own_categories: [], suggest_categories: [] }) as any);
        expect(text).toContain('посмотрите прошлые заказы');
        expect(text).toContain('что ещё вам изготовить');
    });

    it('норма дня соблюдается, клиенты без заказа пропускаются', () => {
        const rows = [row({ last_order_id: null }), ...Array.from({ length: 10 }, (_, i) => row({ last_order_id: 600 + i }))];
        const tasks = buildClientDevTasks(rows as any, 4);
        expect(tasks).toHaveLength(4);
        expect(tasks.every((t) => t.reasonCode === 'development' && t.managerId === 139)).toBe(true);
    });
});

describe('план менеджера развития', () => {
    it('у него только развитие, у других — нет его клиентов', () => {
        const t = (orderId: number, managerId: number, reasonCode: string) =>
            ({ orderId, managerId, reasonCode, number: '', client: '', statusCode: '', statusName: '', amount: 0, reasonText: '', weight: 0 }) as any;
        const plan = new Map<number | null, any[]>([
            [139, [t(1, 139, 'invoice_stale'), t(2, 139, 'contact_today')]],
            [98, [t(3, 98, 'invoice_stale'), t(501, 98, 'development'), t(4, 98, 'development')]],
        ]);
        const devTasks = buildClientDevTasks([row()] as any, 15);
        applyClientDevPlan(plan, new Set([139]), devTasks, new Set([501]));

        expect(plan.get(139)!.map((x) => x.reasonCode)).toEqual(['development']);
        expect(plan.get(139)![0].orderId).toBe(501);
        expect(plan.get(98)!.map((x) => x.orderId)).toEqual([3, 4]);
    });
});

describe('права роли «Менеджер по развитию клиентов»', () => {
    it('как у менеджера ОП: клиенты, заказы, «Мой день», своя зарплата', () => {
        for (const path of ['/analytics', '/orders', '/clients', '/api/clients/1', '/salary/my', '/api/salary/my']) {
            expect(canAccessPath('client_dev', path)).toBe(canAccessPath('manager', path));
            expect(canAccessPath('client_dev', path)).toBe(true);
        }
        expect(getDefaultPathForRole('client_dev')).toBe('/analytics');
    });

    it('без чужой зарплаты, настроек и Штаба', () => {
        for (const path of ['/salary', '/api/salary', '/settings/rules', '/settings/access', '/shtab', '/api/shtab', '/payments']) {
            expect(canAccessPath('client_dev', path)).toBe(false);
        }
    });
});

describe('вечерний отчёт: развитие клиентов', () => {
    it('строка с обзвоном, ответами и деньгами', async () => {
        const { formatOwnerReport } = await import('@/lib/sales-rop/format');
        const text = formatOwnerReport({
            date: '2026-12-15', header: '', rows: [], invoicesToday: 1, overdueContacts: 0, overdueAmount: 0, staleInvoices: 0,
            development: [{ managerName: 'Ярослав', calls: 40, talks: 12, handedToday: 2, acceptedMonth: 3, amountMonth: 1250000 }],
        });
        expect(text).toContain('Развитие клиентов:');
        expect(text).toMatch(/Ярослав: звонков 40, ответили 12; передано заявок сегодня 2; за месяц принято 3 на 1\s250\s000 ₽/);
    });
    it('нет менеджеров развития — блока нет', async () => {
        const { formatOwnerReport } = await import('@/lib/sales-rop/format');
        const text = formatOwnerReport({ date: '2026-12-15', header: '', rows: [], invoicesToday: 1, overdueContacts: 0, overdueAmount: 0, staleInvoices: 0 });
        expect(text).not.toContain('Развитие клиентов');
    });
});

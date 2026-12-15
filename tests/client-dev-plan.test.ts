import { describe, it, expect, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

const { applyClientDevPlan, buildClientDevTasks, clientDevReason } = await import('@/lib/sales-rop/client-dev-plan');
const { canAccessPath, getDefaultPathForRole } = await import('@/lib/rbac');

const row = (over: Record<string, unknown> = {}) => ({
    client_key: '7710140679',
    client_name: 'ООО «Ромашка»',
    client_manager_id: 98,
    sphere_name: 'Лаборатории',
    orders_count: 3,
    total_summ: 1_250_000,
    days_since: 420,
    own_categories: ['Сушильные шкафы', 'Прочее'],
    suggest_categories: ['Муфельные печи', 'Вытяжные шкафы'],
    last_order_id: 501,
    last_order_number: '33341',
    card_ids: [7001],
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

    it('клиент из нескольких юрлиц — в задаче вся группа', () => {
        const text = clientDevReason(row({ entities: 2, entity_names: ['ООО «Ромашка»', 'АО «Ромашка-Юг»'] }) as any);
        expect(text).toContain('Группа из 2 юрлиц: ООО «Ромашка», АО «Ромашка-Юг»');
    });

    it('причина Анны идёт первой строкой задачи', () => {
        const text = clientDevReason(row({ anna_reason: 'Брал трижды, лаборатория — шкафы нужны регулярно.' }) as any);
        expect(text.startsWith('Анна: Брал трижды')).toBe(true);
        expect(text).toContain('что ещё вам изготовить');
    });

    it('без истории категорий — отсылает к прошлым заказам, вопрос остаётся', () => {
        const text = clientDevReason(row({ own_categories: [], suggest_categories: [] }) as any);
        expect(text).toContain('посмотрите прошлые заказы');
        expect(text).toContain('что ещё вам изготовить');
    });

    it('норма дня соблюдается, клиенты без заказа пропускаются', () => {
        const rows = [row({ last_order_id: null }), ...Array.from({ length: 10 }, (_, i) => row({ last_order_id: 600 + i }))];
        const tasks = buildClientDevTasks(rows as any, [139], 4);
        expect(tasks).toHaveLength(4);
        expect(tasks.every((t) => t.reasonCode === 'development' && t.managerId === 139)).toBe(true);
    });

    it('клиент чужого менеджера уходит менеджеру развития, менеджер клиента не меняется', () => {
        const [task] = buildClientDevTasks([row({ client_manager_id: 98 })] as any, [139], 100);
        expect(task.managerId).toBe(139);
    });

    it('двум менеджерам развития — по очереди, каждому не больше нормы', () => {
        const rows = Array.from({ length: 7 }, (_, i) => row({ last_order_id: 700 + i }));
        const tasks = buildClientDevTasks(rows as any, [139, 140], 3);
        expect(tasks.filter((t) => t.managerId === 139)).toHaveLength(3);
        expect(tasks.filter((t) => t.managerId === 140)).toHaveLength(3);
    });
});

describe('план менеджера развития', () => {
    it('у него только развитие, у других — нет клиентов, которых ведёт он', () => {
        const t = (orderId: number, managerId: number, reasonCode: string, clientCardId: number | null = null) =>
            ({ orderId, managerId, reasonCode, clientCardId, number: '', client: '', statusCode: '', statusName: '', amount: 0, reasonText: '', weight: 0 }) as any;
        const plan = new Map<number | null, any[]>([
            [139, [t(1, 139, 'invoice_stale'), t(2, 139, 'contact_today')]],
            [98, [t(3, 98, 'invoice_stale', 7001), t(5, 98, 'development', 7001), t(6, 98, 'reactivation', 7002), t(4, 98, 'development', 8000)]],
        ]);
        const devTasks = buildClientDevTasks([row()] as any, [139], 100);
        applyClientDevPlan(plan, new Set([139]), devTasks, new Set([7001, 7002]));

        expect(plan.get(139)!.map((x) => x.reasonCode)).toEqual(['development']);
        expect(plan.get(139)![0].orderId).toBe(501);
        // Счёт по клиенту остаётся у его менеджера, развитие — уходит.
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

describe('выход менеджера развития на мощность (владелец 14.12.2026)', async () => {
    const { clientDevNormForDay, parseClientDevStarts, parseClientDevRamp } = await import('@/lib/sales-rop/client-dev-plan');
    const ramp = [25, 50, 75, 90];
    const norm = (today: string, start: string | null = '2026-12-14') => clientDevNormForDay({ fullNorm: 100, startDate: start, ramp, today });

    it('норма по неделям от даты выхода, со 2-го месяца — полная', () => {
        expect(norm('2026-12-14')).toBe(25);
        expect(norm('2026-12-20')).toBe(25);
        expect(norm('2026-12-21')).toBe(50);
        expect(norm('2026-12-28')).toBe(75);
        expect(norm('2027-01-04')).toBe(90);
        expect(norm('2027-01-11')).toBe(100);
    });

    it('нет даты или дата в будущем — полная норма', () => {
        expect(norm('2026-12-14', null)).toBe(100);
        expect(norm('2026-12-10')).toBe(100);
    });

    it('настройки разбираются, мусор пропускается', () => {
        expect(parseClientDevStarts('139:2026-12-14, мусор, 200 : 2027-01-10')).toEqual(new Map([[139, '2026-12-14'], [200, '2027-01-10']]));
        expect(parseClientDevRamp('25, 50,75,90')).toEqual([25, 50, 75, 90]);
        expect(parseClientDevRamp('')).toEqual([]);
    });

    it('у каждого менеджера развития своя норма', async () => {
        const { buildClientDevTasks } = await import('@/lib/sales-rop/client-dev-plan');
        const rows = Array.from({ length: 10 }, (_, i) => ({ client_key: `c${i}`, last_order_id: 1000 + i, last_order_number: String(1000 + i), client_name: `К${i}`, total_summ: 1 }));
        const tasks = buildClientDevTasks(rows as any, [139, 140], (id) => (id === 139 ? 2 : 5));
        expect(tasks.filter((x) => x.managerId === 139)).toHaveLength(2);
        expect(tasks.filter((x) => x.managerId === 140)).toHaveLength(5);
    });
});

/**
 * Дата следующего контакта в развитии (Ярослав, 16.12.2026): «Агромакс» на
 * 01.02.2027 не вернулся бы в план, «ОФИС-СНАБ» висел без нужды звонить.
 */
import { beforeEach, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ due: [] as any[], ready: [] as any[] }));
vi.mock('@/lib/client-dev-managers', () => ({ getClientDevManagerIds: async () => new Set([139]) }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: () => {
            const q: any = {};
            for (const m of ['select', 'eq', 'not', 'order']) q[m] = () => q;
            q.limit = async (n: number) => ({ data: db.ready.slice(0, n), error: null });
            return q;
        },
        rpc: async (name: string) => ({ data: name === 'sales_client_dev_due' ? db.due : [], error: null }),
    },
}));

const { arrangeClientDevPlan, dueTask, shouldIssueAfterLeftovers } = await import('@/lib/sales-rop/client-dev-plan');
const { orderQueue, DEFAULT_NOW_SETTINGS, clientClock } = await import('@/lib/sales-rop/now-rules');

const due = {
    manager_id: 139, client_id: 2563, due_on: '2027-02-01', comment: 'Есть интерес. Общался с Сергеем.',
    order_id: 35830, order_number: '35830', client_name: 'Агромакс', amount: 2859119,
    reason_text: 'Перенесено с 15.12, не сделано. Анна: берёт регулярно',
};
const opts = { today: '2027-02-01', perDay: 3, touchDays: 60 };

beforeEach(() => {
    db.due = [due];
    db.ready = Array.from({ length: 10 }, (_, i) => ({
        client_key: `k${i}`, dev_reason: 'берёт',
        dev_candidate: { client_name: `К${i}`, last_order_id: 100 + i, last_order_number: `${100 + i}`, card_ids: [i + 1] },
    }));
});

it('в назначенный день клиент приходит тому, кто поставил дату, и входит в норму', async () => {
    const tasks = (await arrangeClientDevPlan(new Map(), opts)).get(139)!;
    expect(tasks).toHaveLength(3);
    expect(tasks[0]).toMatchObject({ orderId: 35830, clientCardId: 2563, managerId: 139 });
    expect(tasks[0].reasonText).toBe('По вашей дате 01.02: «Есть интерес. Общался с Сергеем.».\nАнна: берёт регулярно');
});

it('остаток не прозвонен — новых нет, но клиент по дате приходит; менеджера нет — не приходит никто', async () => {
    expect((await arrangeClientDevPlan(new Map(), { ...opts, skip: () => true })).get(139)).toHaveLength(1);
    expect((await arrangeClientDevPlan(new Map(), { ...opts, absent: () => true })).get(139)).toBeUndefined();
});

it('другому менеджеру этого клиента в тот же день не ставим', async () => {
    const other = { orderId: 1, reasonCode: 'development', clientCardId: 2563 } as any;
    expect((await arrangeClientDevPlan(new Map([[98, [other]]]), opts)).get(98)).toEqual([]);
});

it('пояснение не обрастает прошлыми датами', () => {
    const again = dueTask({ ...due, due_on: '2027-03-05', comment: null, reason_text: dueTask(due).reasonText });
    expect(again.reasonText).toBe('По вашей дате 05.03.\nАнна: берёт регулярно');
});

it('остаток и клиенты по датам сделаны — выдаём новых', () => {
    const dated = { reason_code: 'development', reason_text: 'По вашей дате 01.02.' };
    expect(shouldIssueAfterLeftovers([dated, { reason_code: 'development', reason_text: 'Перенесено с 15.12, не сделано.' }], 0)).toBe(true);
    expect(shouldIssueAfterLeftovers([dated, { reason_code: 'development', reason_text: 'Анна: …' }], 0)).toBe(false);
});

it('клиент по дате стоит первым в развитии, даже если сумма меньше', () => {
    const now = new Date('2027-02-01T08:00:00Z');
    const item = (key: string, amount: number, dueByDate: boolean) => ({
        key, kind: 'call', block: 'development', amount, dueByDate, parts: { action: false, note: false, step: false },
        noAnswers: 0, lastNoAnswerAt: null, deferred: false, clock: clientClock(0, 11 * 60, DEFAULT_NOW_SETTINGS),
    }) as any;
    expect(orderQueue([item('big', 9e6, false), item('due', 1000, true)], now, DEFAULT_NOW_SETTINGS).map((x: any) => x.key)).toEqual(['due', 'big']);
});

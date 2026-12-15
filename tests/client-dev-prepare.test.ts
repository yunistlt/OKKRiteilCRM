/**
 * Список клиентов менеджеру развития готовит фон, утром Роман берёт готовое.
 * 15.12.2026 подбор в 08:00 оборвался по таймауту базы, и менеджер развития
 * остался без плана на день.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
    prepared: [] as any[],
    rpc: [] as Array<{ name: string; args: any }>,
    answers: {} as Record<string, Array<{ data?: any; error?: { message: string } }>>,
}));

vi.mock('@/lib/client-dev-managers', () => ({ getClientDevManagerIds: async () => new Set([139]) }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: () => {
            const q: any = { day: null };
            for (const m of ['select', 'not', 'order']) q[m] = () => q;
            q.eq = (_c: string, v: string) => { q.day = v; return q; };
            q.limit = async (n: number) => ({ data: state.prepared.filter((r) => r.day === q.day).slice(0, n), error: null });
            return q;
        },
        rpc: async (name: string, args: any) => {
            state.rpc.push({ name, args });
            const next = state.answers[name]?.shift();
            return { data: next?.data ?? null, error: next?.error ?? null };
        },
    },
}));

const { arrangeClientDevPlan, prepareClientDevDay, readyRowToCandidate } = await import('@/lib/sales-rop/client-dev-plan');

const TODAY = '2026-12-16';
const timeout = { error: { message: 'canceling statement due to statement timeout' } };
const row = (i: number) => ({
    day: TODAY,
    client_key: `k${i}`,
    dev_reason: 'берёт регулярно',
    dev_candidate: { client_name: `Клиент ${i}`, orders_count: 2, total_summ: 1000, last_order_id: 100 + i, last_order_number: `${100 + i}`, card_ids: [i], last_purchase_on: '2025-12-16' },
});
const calls = (name: string) => state.rpc.filter((c) => c.name === name).length;

beforeEach(() => { state.prepared = []; state.rpc = []; state.answers = {}; });

describe('утро: Роман берёт готовый список', () => {
    it('готовый список есть — тяжёлый подбор не запускается, норма соблюдена', async () => {
        state.prepared = Array.from({ length: 100 }, (_, i) => row(i + 1));
        const plan = await arrangeClientDevPlan(new Map(), { today: TODAY, perDay: () => 25, touchDays: 60 });
        expect(plan.get(139)).toHaveLength(25);
        expect(calls('sales_client_dev_ready')).toBe(0);
        expect(plan.get(139)![0].reasonText).toContain('последняя 365 дн назад');
    });

    it('вчерашний список на сегодня не годится — подбираем на месте', async () => {
        state.prepared = [{ ...row(1), day: '2026-12-15' }];
        state.answers.sales_client_dev_ready = [timeout, { data: [{ client_key: 'x', last_order_id: 7, card_ids: [9] }] }];
        const plan = await arrangeClientDevPlan(new Map(), { today: TODAY, perDay: 25, touchDays: 60 });
        expect(calls('sales_client_dev_ready')).toBe(2);
        expect(plan.get(139)).toHaveLength(1);
    });
});

describe('фон: подготовка списка', () => {
    const opts = { today: TODAY, fullNorm: 100, touchDays: 60 };

    it('таймаут — пробуем ещё раз', async () => {
        state.answers.sales_client_dev_prepare = [timeout, { data: 100 }];
        expect(await prepareClientDevDay(opts)).toEqual({ prepared: 100, already: false });
        expect(calls('sales_client_dev_prepare')).toBe(2);
    });

    it('список уже готов — повторно не подбираем', async () => {
        state.prepared = [row(1)];
        expect(await prepareClientDevDay(opts)).toEqual({ prepared: 0, already: true });
        expect(state.rpc).toHaveLength(0);
    });

    it('три таймаута или другая ошибка — сбой виден, а не молчание', async () => {
        state.answers.sales_client_dev_prepare = [timeout, timeout, timeout];
        await expect(prepareClientDevDay(opts)).rejects.toThrow('timeout');
        state.rpc = [];
        state.answers.sales_client_dev_prepare = [{ error: { message: 'нет функции' } }];
        await expect(prepareClientDevDay(opts)).rejects.toThrow('нет функции');
        expect(calls('sales_client_dev_prepare')).toBe(1);
    });
});

it('нет даты последней покупки — «дней назад» не выдумываем', () => {
    expect(readyRowToCandidate({ client_key: 'k', dev_reason: null, dev_candidate: {} }, TODAY).days_since).toBeNull();
});

describe('сначала вчерашние, потом новые (владелец 15.12.2026)', async () => {
    const { shouldIssueAfterLeftovers } = await import('@/lib/sales-rop/client-dev-plan');
    const carried = { reason_code: 'development', reason_text: 'Перенесено с 15.12, не сделано. Анна: …' };
    const fresh = { reason_code: 'development', reason_text: 'Анна: …' };

    it('остаток не прозвонен — новых не даём', () => {
        expect(shouldIssueAfterLeftovers([carried, carried], 1)).toBe(false);
    });
    it('остаток прозвонен — выдаём сегодняшних', () => {
        expect(shouldIssueAfterLeftovers([carried, carried], 0)).toBe(true);
    });
    it('новых сегодня уже давали или переноса не было — второй раз не выдаём', () => {
        expect(shouldIssueAfterLeftovers([carried, fresh], 0)).toBe(false);
        expect(shouldIssueAfterLeftovers([fresh], 0)).toBe(false);
        expect(shouldIssueAfterLeftovers([], 0)).toBe(false);
    });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: {} as Record<string, any[]>, chat: vi.fn(), notify: vi.fn(), free: vi.fn() }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: (t: string) => {
            const q: any = { then: (f: any) => Promise.resolve({ data: h.rows[t] ?? [], error: null }).then(f) };
            for (const m of ['select', 'in', 'eq', 'gte', 'limit']) q[m] = () => q;
            q.maybeSingle = async () => ({ data: (h.rows[t] ?? [])[0] ?? null });
            return q;
        },
    },
}));
vi.mock('@/lib/notify/send', () => ({ sendNotification: h.notify }));
vi.mock('@/lib/tseh-chat', () => ({ sendTsehChat: h.chat }));
vi.mock('@/lib/sales-rop/voicebot', () => ({ freeExtensions: h.free }));
vi.mock('@/lib/sales-rop/workdays', () => ({ loadWorkCalendar: async () => ({}), isWorkingDay: () => true }));

const { loadSpecialists, notifySpecialist, parseSpecialistHours, specialistMessage } = await import('@/lib/sales-rop/voicebot-specialist');
const routes = { sales: ['120'], shipping: ['117'], complaint: ['118'] };
const staff = [{ ext: '117', name: 'Екатерина', surname: 'Симонова' }];

beforeEach(() => {
    vi.clearAllMocks();
    h.rows = { sales_rop_settings: [{ key: 'voicebot_specialist_hours', value: '8-17' }, { key: 'voicebot_shipping_chat', value: 'Симонова' }] };
    h.free.mockImplementation(async (l: string[]) => ({ free: l, checked: true }));
});

describe('часы и занятость специалистов', () => {
    it('разбор часов', () => {
        expect(parseSpecialistHours('8-17')).toEqual({ startHour: 8, endHour: 17 });
        expect(parseSpecialistHours('')).toBeNull();
        expect(parseSpecialistHours('17-8')).toBeNull();
    });
    it('07:22 МСК — не соединяем; 10:00 — соединяем', async () => {
        const early = await loadSpecialists(routes, staff, new Date('2026-12-22T04:22:00Z'));
        expect(early.shipping).toEqual({ ext: '117', name: 'Екатерина', available: false });
        const day = await loadSpecialists(routes, staff, new Date('2026-12-22T07:00:00Z'));
        expect(day.shipping.available).toBe(true);
    });
    it('на другой линии — не соединяем', async () => {
        h.free.mockResolvedValue({ free: ['118'], checked: true });
        const r = await loadSpecialists(routes, staff, new Date('2026-12-22T07:00:00Z'));
        expect([r.shipping.available, r.complaint.available]).toEqual([false, true]);
    });
});

describe('сообщение специалисту', () => {
    const base = { service: 'shipping' as const, phone: '+7 345 239-43-45', at: '2026-12-22T04:22:57Z', order: { number: '900760', customer: 'ООО «Оптунас»', managerId: 98 } };
    it('вопрос назван', () => {
        const t = specialistMessage({ ...base, facts: { kind: 'question', summary: 'Когда можно забрать шкаф?', name: 'Юлия' } as any });
        expect(t).toContain('07:22 МСК, соединить с логистом не получилось');
        expect(t).toContain('Заказ: 900760, ООО «Оптунас»');
        expect(t).toContain('Вопрос: Когда можно забрать шкаф?');
    });
    it('отключился молча', () => {
        expect(specialistMessage({ ...base, facts: {} as any })).toContain('Вопрос клиент не назвал');
    });
    const call = { taskId: 1, service: 'shipping' as const, phoneKey: '3452394345', orderId: 5, question: true, text: () => 'текст', now: new Date() };
    it('уходит в ЦехУспех, менеджера не трогаем', async () => {
        h.rows.orders = [{ number: '900760', customer_name: 'Оптунас', manager_id: 98 }];
        h.chat.mockResolvedValue({ ok: true });
        await notifySpecialist(call);
        expect(h.chat).toHaveBeenCalledWith({ recipient: 'Симонова', text: 'текст', requestId: 'okk-inbound-1', orderNumber: '900760' });
        expect(h.notify).not.toHaveBeenCalled();
    });
    it('ЦехУспех не принял — менеджеру заказа', async () => {
        h.rows.orders = [{ number: '900760', customer_name: 'Оптунас', manager_id: 98 }];
        h.chat.mockResolvedValue({ ok: false, error: '404' });
        await notifySpecialist(call);
        expect(h.notify.mock.calls[0][2]).toEqual({ managerId: 98, fallbackToGroup: true });
    });
    it('молчаливый повтор подряд — второй раз не пишем, вопрос — пишем', async () => {
        h.rows.sales_rop_now_event = [{ id: 7 }];
        h.chat.mockResolvedValue({ ok: true });
        await notifySpecialist({ ...call, question: false });
        expect(h.chat).not.toHaveBeenCalled();
        await notifySpecialist(call);
        expect(h.chat).toHaveBeenCalledTimes(1);
    });
});

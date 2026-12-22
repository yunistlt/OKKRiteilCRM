import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));
vi.mock('@/lib/shtab/external/client', () => ({ externalDbConfigured: () => false, queryExternal: vi.fn() }));

const { orderInfoText, sayDate } = await import('@/lib/sales-rop/voicebot-order-info');

const now = new Date('2026-12-22T12:00:00Z');
const base = { status: 'В производстве', planShip: null, ready: null, shipped: null, transport: null, wayBill: null, pickup: false };

describe('sayDate — дата словами', () => {
    it('текущий год — без года', () => expect(sayDate('2026-12-29', now)).toBe('29 декабря'));
    it('другой год — с годом', () => expect(sayDate('2027-01-08', now)).toBe('8 января 2027 года'));
    it('пусто и мусор — null', () => {
        expect(sayDate(null, now)).toBeNull();
        expect(sayDate('0000-00-00', now)).toBeNull();
    });
});

describe('orderInfoText — что Василиса скажет о заказе', () => {
    it('заказа в ЦехУспехе нет — молчит', () => expect(orderInfoText('1', null, now)).toBeNull());
    it('в производстве, дата стоит — называет её', () => {
        const t = orderInfoText('900485', { ...base, planShip: '2026-12-29' }, now)!;
        expect(t).toContain('Заказ №900485');
        expect(t).toContain('«В производстве»');
        expect(t).toContain('Дата предполагаемой отгрузки: 29 декабря');
    });
    it('даты нет — прямо запрещает называть', () => {
        const t = orderInfoText('51309', { ...base, status: 'Новый', pickup: true }, now)!;
        expect(t).toContain('в системе не стоит');
        expect(t).not.toMatch(/\d+ (января|декабря)/);
        expect(t).toContain('самовывоз');
    });
    it('отгружен — дата и накладная, план уже не нужен', () => {
        const t = orderInfoText('50212', { ...base, status: 'Отгружен', planShip: '2025-12-12', ready: '2025-12-13', shipped: '2025-12-16', transport: 'Деловые Линии', wayBill: '59288992' }, now)!;
        expect(t).toContain('отгружен 16 декабря 2025 года');
        expect(t).toContain('59288992');
        expect(t).toContain('Деловые Линии');
        expect(t).not.toContain('12 декабря');
    });
    it('готов, но не отгружен — про транспортную не выдумывает', () => {
        const t = orderInfoText('7', { ...base, status: 'Готов к отгрузке', ready: '2026-12-21' }, now)!;
        expect(t).toContain('готов к отгрузке с 21 декабря');
        expect(t).toContain('скажет логист');
    });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Живой входящий с известного номера (ветка by_caller секретаря Телфина).
 * Владелец 14.12.2026: заказ клиента в рекламации — сразу специалисту по
 * рекламациям, в производстве / доставке — сразу логисту; иначе, как раньше,
 * хозяину клиента.
 */

const findServiceRoute = vi.fn();
const findOwnerByCallerPhone = vi.fn();
const logInsert = vi.fn(async () => ({ error: null }));

vi.mock('@/lib/retailcrm/leads', () => ({ createSecretaryLead: vi.fn() }));

vi.mock('@/lib/secretary/core', () => ({
    findOrderByNumber: vi.fn(),
    getManagerById: vi.fn(),
    transferTargetById: vi.fn(),
    findOwnerByCallerPhone: (...args: unknown[]) => findOwnerByCallerPhone(...args),
    findServiceRoute: (...args: unknown[]) => findServiceRoute(...args),
}));

vi.mock('@/utils/supabase', () => ({
    supabase: { from: () => ({ insert: logInsert }) },
}));

process.env.TELPHIN_FALLBACK_EXTENSION = '200';
delete process.env.TELPHIN_SECRETARY_TOKEN;

const { GET } = await import('@/app/api/telphin/secretary/route');

async function call(caller: string) {
    const url = new URL('https://okk.test/api/telphin/secretary');
    url.searchParams.set('mode', 'by_caller');
    url.searchParams.set('CallerIDNum', caller);
    url.searchParams.set('CallID', 'c1');
    const res = await GET(new NextRequest(url));
    return res.text();
}

function lastLog(): any {
    const calls = logInsert.mock.calls as unknown as Array<[any]>;
    return calls[calls.length - 1][0];
}

describe('секретарь Телфина: рекламация и производство', () => {
    beforeEach(() => {
        findServiceRoute.mockReset();
        findOwnerByCallerPhone.mockReset();
        logInsert.mockClear();
        findOwnerByCallerPhone.mockResolvedValue({ id: 98, name: 'Евгения Матвеева', extension: '105', by: 'client' });
    });

    it('рекламация — на специалиста по рекламациям, не на менеджера', async () => {
        findServiceRoute.mockResolvedValue({ service: { service: 'complaint', extension: '118', orderId: 54791, orderNumber: '54791' }, dealManagerId: null });
        const xml = await call('79990001122');
        expect(xml).toContain('118');
        expect(xml).toContain('специалистом по рекламациям');
        expect(xml).not.toContain('105');
        expect(findOwnerByCallerPhone).not.toHaveBeenCalled();
        expect(lastLog()).toMatchObject({ decision: 'routed_complaint', extension: '118', order_id: 54791, order_number: '54791' });
    });

    it('производство / доставка — на логиста', async () => {
        findServiceRoute.mockResolvedValue({ service: { service: 'shipping', extension: '117', orderId: 54800, orderNumber: '54800' }, dealManagerId: null });
        const xml = await call('79990001122');
        expect(xml).toContain('117');
        expect(xml).toContain('логистом');
        expect(lastLog()).toMatchObject({ decision: 'routed_shipping', extension: '117' });
    });

    it('ни рекламации, ни производства — как раньше, хозяину клиента', async () => {
        findServiceRoute.mockResolvedValue({ service: null, dealManagerId: null });
        const xml = await call('79990001122');
        expect(xml).toContain('105');
        expect(lastLog()).toMatchObject({ decision: 'routed_by_caller', manager_id: 98 });
    });

    it('заказ отгружен, есть новая сделка — поиск получает её менеджера', async () => {
        findServiceRoute.mockResolvedValue({ service: null, dealManagerId: 98 });
        await call('79990001122');
        expect(findOwnerByCallerPhone).toHaveBeenCalledWith(expect.anything(), 98);
        expect(lastLog()).toMatchObject({ decision: 'routed_by_caller', manager_id: 98 });
    });
});

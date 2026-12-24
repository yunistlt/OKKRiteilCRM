import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrderUpd } from '@/lib/own-crm/tseh-upd';

const reply = (body: unknown, status = 200) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

describe('УПД заказа из ЦехУспеха', () => {
    beforeEach(() => {
        vi.stubEnv('TSEH_API_URL', 'https://tseh.test/');
        vi.stubEnv('TSEH_API_KEY', 'k');
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

    it('отдаёт документы и спрашивает по номеру заказа с ключом', async () => {
        reply({ documents: [{ name: 'УПД №15 от 24.12.2026', status: 'подписан' }, { name: '', status: 'x' }] });
        expect(await loadOrderUpd('900949')).toEqual([{ name: 'УПД №15 от 24.12.2026', status: 'подписан' }]);
        const [url, init] = vi.mocked(fetch).mock.calls[0];
        expect(url).toBe('https://tseh.test/api/external/okk/orders/900949/upd');
        expect((init?.headers as Record<string, string>)['X-Api-Key']).toBe('k');
    });
    it('«нет УПД» и «не узнали» — разные ответы', async () => {
        reply({ documents: [] });
        expect(await loadOrderUpd('1')).toEqual([]);
        reply({ error: 'нет' }, 404);
        expect(await loadOrderUpd('1')).toBeNull();
        vi.stubEnv('TSEH_API_KEY', '');
        expect(await loadOrderUpd('1')).toBeNull();
    });
});

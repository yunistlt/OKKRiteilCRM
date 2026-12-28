import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrderUpd, loadOrderUpdFile } from '@/lib/own-crm/tseh-upd';

const reply = (body: unknown, status = 200) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

describe('УПД заказа из ЦехУспеха', () => {
    beforeEach(() => {
        vi.stubEnv('TSEH_API_URL', 'https://tseh.test/');
        vi.stubEnv('TSEH_API_KEY', 'k');
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

    it('отдаёт документы и спрашивает по номеру заказа с ключом', async () => {
        reply({ documents: [{ id: 7, name: 'УПД №15 от 24.12.2026', ext: 'pdf', status: 'подписан' }, { id: 8, name: 'Договор №900949', ext: 'DOCX', status: 'ждёт подписи' }, { name: '', status: 'x' }] });
        expect(await loadOrderUpd('900949')).toEqual([{ id: 7, name: 'УПД №15 от 24.12.2026', ext: 'pdf', status: 'подписан' }, { id: 8, name: 'Договор №900949', ext: 'docx', status: 'ждёт подписи' }]);
        const [url, init] = vi.mocked(fetch).mock.calls[0];
        expect(url).toBe('https://tseh.test/api/external/okk/orders/900949/upd');
        expect((init?.headers as Record<string, string>)['X-Api-Key']).toBe('k');
    });
    it('старая сборка ЦехУспеха без номера файла — статус виден, файл не открывается', async () => {
        reply({ documents: [{ name: 'УПД №15', status: 'подписан' }] });
        expect(await loadOrderUpd('1')).toEqual([{ id: null, name: 'УПД №15', ext: 'pdf', status: 'подписан' }]);
    });
    it('забирает сам PDF, а отказ не выдаёт за файл', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('%PDF-1', { status: 200 })));
        expect(new TextDecoder().decode((await loadOrderUpdFile('1020А', 7))!)).toBe('%PDF-1');
        expect(vi.mocked(fetch).mock.calls[0][0]).toBe(`https://tseh.test/api/external/okk/orders/${encodeURIComponent('1020А')}/upd/7`);
        reply({ error: 'нет' }, 404);
        expect(await loadOrderUpdFile('1', 7)).toBeNull();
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

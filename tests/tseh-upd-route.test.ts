import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@/lib/auth', () => ({ getSession: async () => session.value }));

import { GET } from '@/app/api/orders/[id]/upd/[fileId]/route';

const open = (id: string, fileId: string) =>
    GET(new Request(`http://okk.test/x?name=${encodeURIComponent('УПД №15')}`), { params: Promise.resolve({ id, fileId }) });

describe('открыть УПД заказа', () => {
    beforeEach(() => {
        vi.stubEnv('TSEH_API_URL', 'https://tseh.test');
        vi.stubEnv('TSEH_API_KEY', 'k');
        vi.stubGlobal('fetch', vi.fn(async () => new Response('%PDF-1', { status: 200 })));
        session.value = { user: { id: '1' } };
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

    it('отдаёт PDF для просмотра в окне с русским именем', async () => {
        const res = await open(encodeURIComponent('1020А'), '7');
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toBe('application/pdf');
        expect(res.headers.get('Content-Disposition')).toBe(`inline; filename*=UTF-8''${encodeURIComponent('УПД №15.pdf')}`);
        expect(await res.text()).toBe('%PDF-1');
        expect(vi.mocked(fetch).mock.calls[0][0]).toContain(`/orders/${encodeURIComponent('1020А')}/upd/7`);
    });
    it('без входа и с чужим номером файла в ЦехУспех не ходит', async () => {
        expect((await open('1', '../7')).status).toBe(404);
        session.value = null;
        expect((await open('1', '7')).status).toBe(401);
        expect(fetch).not.toHaveBeenCalled();
    });
});

import { describe, expect, it, vi } from 'vitest';

const PAGE = '<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6"> <![endif]--><head>\n<title>supabase.co | 522: Connection timed out</title></head><body><div>Error</div></body></html>';

vi.mock('@supabase/supabase-js', () => ({
    createClient: () => ({
        from: () => {
            const builder: any = {
                select: () => builder,
                ilike: () => builder,
                or: () => builder,
                abortSignal: () => builder,
                limit: () => builder,
                then: (resolve: any) => resolve({ data: null, error: { message: PAGE } }),
            };
            return builder;
        },
    }),
}));

process.env.LVZ_SUPABASE_URL = 'http://localhost';
process.env.LVZ_SUPABASE_ANON_KEY = 'test';

import { GET } from '@/app/api/catalog/search/route';
import { CATALOG_DOWN_NOTE, catalogPing, shortCatalogError } from '@/lib/shtab/lvz';
import { nextCatalogState } from '@/lib/shtab/catalog-watchdog';

describe('каталог сайта лежит', () => {
    it('менеджер видит одну понятную фразу, а не страницу ошибки', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await GET(new Request('http://localhost/api/catalog/search?q=' + encodeURIComponent('ШСО-04')));
        expect(await res.json()).toEqual({ items: [], unavailable: true, note: CATALOG_DOWN_NOTE });
    });

    it('причина для журнала — одной строкой', async () => {
        expect(shortCatalogError(PAGE)).toBe('supabase.co | 522: Connection timed out');
        expect(shortCatalogError('')).toBe('нет ответа');
        expect(shortCatalogError('canceling statement due to statement timeout')).toBe('canceling statement due to statement timeout');
        expect(await catalogPing()).toEqual({ ok: false, reason: 'supabase.co | 522: Connection timed out' });
    });

    it('сигнал — со второго сбоя подряд, один раз, и один раз о восстановлении', () => {
        let state: any = '';
        const actions = [false, true, false, false, false, true, true].map((ok) => {
            const next = nextCatalogState(state, ok);
            state = next.state;
            return next.action;
        });
        expect(actions).toEqual(['none', 'none', 'none', 'alert', 'none', 'recovered', 'none']);
    });
});

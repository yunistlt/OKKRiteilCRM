import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ settings: {} as Record<string, string>, state: null as string | null, saved: null as any, fail: false }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: (table: string) => ({
            select: () => ({
                in: async (_: string, keys: string[]) => db.fail
                    ? { data: null, error: { message: 'нет базы' } }
                    : { data: keys.filter((k) => k in db.settings).map((key) => ({ key, value: db.settings[key] })), error: null },
                eq: () => ({ maybeSingle: async () => ({ data: table === 'sync_state' && db.state ? { value: db.state } : null }) }),
            }),
            upsert: async (rows: any[]) => { db.saved = rows[0]; return { error: null }; },
        }),
    },
}));
vi.mock('next/cache', () => ({ unstable_cache: (f: any) => f }));
const queryExternal = vi.hoisted(() => vi.fn());
vi.mock('@/lib/shtab/external/client', () => ({ externalDbConfigured: () => true, queryExternal }));

const { termWords, termFromState, mentionsTerm, refreshProductionTerm, loadProductionTerm, loadTermOnScreen } = await import('@/lib/sales-rop/production-term');

const now = new Date('2026-12-28T03:20:00Z');
const at = (days: number) => new Date(now.getTime() - days * 86400e3).toISOString();
const state = (days: number) => JSON.stringify({ backlog: 20757196, capacity: 12e6, at: at(days) });

beforeEach(() => {
    Object.assign(db, { settings: {}, state: null, saved: null, fail: false });
    queryExternal.mockReset();
});

describe('termWords — загрузка в слова', () => {
    it.each([
        [20757196, 'полтора-два месяца'], [18e6, 'полтора-два месяца'], [17.9e6, 'месяц-полтора'],
        [24e6, 'два-два с половиной месяца'], [3e6, 'месяц-полтора'],
    ])('%s ₽ при 12 млн — %s', (sum, words) => expect(termWords(sum, 12e6)).toBe(words));
    it('нечего считать или завал — молчим', () => {
        for (const [b, c] of [[0, 12e6], [NaN, 12e6], [20e6, 0], [60e6, 12e6]]) expect(termWords(b, c)).toBeNull();
    });
});

describe('termFromState — годен ли расчёт', () => {
    it('неделя — да, 11 дней и мусор — нет', () => {
        expect(termFromState(state(7), now)).toBe('полтора-два месяца');
        expect(termFromState(state(11), now)).toBeNull();
        for (const bad of [null, '', '{}', 'x']) expect(termFromState(bad, now)).toBeNull();
    });
});

describe('mentionsTerm — подсказки со сроком', () => {
    it.each([
        'Сроки изготовления обычно составляют 10-15 рабочих дней.', 'Сделаем за две недели', 'Готово будет через месяц', 'пятнадцать дней',
    ])('%s', (t) => expect(mentionsTerm(t)).toBe(true));
    it.each(['Минимальная предоплата составляет 60%.', 'Добрый день, какой шкаф вас интересует?', 'Хорошего дня!', ''])('без срока: %s', (t) => expect(mentionsTerm(t)).toBe(false));
});

describe('недельный расчёт', () => {
    it('складывает статусы и сохраняет', async () => {
        db.settings = { production_term_statuses: 'Новый, В производстве' };
        queryExternal.mockResolvedValueOnce([{ Total: '16287780' }, { Total: 2292563 }]).mockResolvedValueOnce([{ Total: '35519287' }]);
        const r = await refreshProductionTerm(now);
        expect(r.words).toBe('полтора-два месяца');
        expect(JSON.parse(db.saved.value)).toMatchObject({ backlog: 18580343, capacity: 11839762 });
        expect(queryExternal.mock.calls[0][2]).toEqual(['Новый', 'В производстве']);
    });
    it('пусто в ЦехУспехе — старое не затирает', async () => {
        queryExternal.mockResolvedValue([]);
        await expect(refreshProductionTerm(now)).rejects.toThrow();
        queryExternal.mockResolvedValueOnce([{ Total: 5e6 }]).mockResolvedValueOnce([{ Total: null }]);
        await expect(refreshProductionTerm(now)).rejects.toThrow('отгрузок');
        expect(db.saved).toBeNull();
    });
});

describe('loadProductionTerm — что получит Василиса', () => {
    it('только когда включено', async () => {
        db.state = state(1);
        expect(await loadProductionTerm(now)).toBeNull();
        db.settings = { voicebot_inbound_production_term: 'true' };
        expect(await loadProductionTerm(now)).toBe('полтора-два месяца');
        db.fail = true;
        expect(await loadProductionTerm(now)).toBeNull();
    });
});

describe('loadTermOnScreen — строка в шапке', () => {
    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
    afterEach(() => { vi.useRealTimers(); });
    it('видна и при выключенной Василисе, без сумм, в ЦехУспех не ходит', async () => {
        db.state = state(3);
        expect(await loadTermOnScreen(now)).toEqual({ text: '1,5–2 месяца', at: at(3) });
        expect(queryExternal).not.toHaveBeenCalled();
    });
    it('расчёта нет — считает сама; ЦехУспех не ответил — скрыта', async () => {
        queryExternal.mockResolvedValueOnce([{ Total: 20757196 }]).mockResolvedValueOnce([{ Total: 35519287 }]);
        expect(await loadTermOnScreen(now)).toEqual({ text: '1,5–2 месяца', at: now.toISOString() });
        queryExternal.mockRejectedValue(new Error('нет связи'));
        expect(await loadTermOnScreen(now)).toBeNull();
    });
});

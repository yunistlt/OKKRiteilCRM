import { describe, expect, it } from 'vitest';
import { fitDay, type NowBlock } from '@/lib/sales-rop/now-rules';

const c = (key: string, block: NowBlock, contactDate: string | null = null, done = false) => ({ key, block, contactDate, done });
const D = '2026-12-14';

describe('fitDay — состав дня (владелец 13.12.2026)', () => {
    it('развитие клиентов выключено — блока нет', () => {
        const out = fitDay([c('a', 'hot'), c('b', 'development')], { developmentEnabled: false, dayMax: 50 }, D);
        expect(out.map((x) => x.key)).toEqual(['a']);
    });

    it('включено — блок на месте', () => {
        expect(fitDay([c('a', 'hot'), c('b', 'development')], { developmentEnabled: true, dayMax: 50 }, D)).toHaveLength(2);
    });

    it('больше максимума — режем только тендеры: сначала сегодняшние, потом с наименьшей просрочкой', () => {
        const cards = [
            c('h', 'hot'), c('w', 'work'),
            c('t-new', 'tender', '2026-12-10'), c('t-old', 'tender', '2026-06-01'), c('t-today', 'tender', D), c('t-mid', 'tender', '2026-09-01'),
        ];
        const out = fitDay(cards, { developmentEnabled: false, dayMax: 4 }, D).map((x) => x.key);
        expect(out).toEqual(['h', 'w', 't-new', 't-today']);
    });

    it('отработанный и взятый тендер не отрезаются', () => {
        const cards = [c('h', 'hot'), c('t1', 'tender', '2026-06-01'), c('t2', 'tender', '2026-11-01', true), c('t3', 'tender', '2026-12-01')];
        const out = fitDay(cards, { developmentEnabled: false, dayMax: 3 }, D, 't1').map((x) => x.key);
        expect(out).toEqual(['h', 't1', 't2']);
    });

    it('не тендеры при переполнении не трогаем', () => {
        expect(fitDay([c('a', 'new'), c('b', 'work'), c('t', 'tender', D)], { developmentEnabled: false, dayMax: 1 }, D).map((x) => x.key)).toEqual(['a', 'b']);
    });
});

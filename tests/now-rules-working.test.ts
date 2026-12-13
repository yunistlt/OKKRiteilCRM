import { describe, expect, it } from 'vitest';
import { blocksForWorking, blockFor, DEFAULT_STATUS_BLOCKS } from '@/lib/sales-rop/now-rules';

describe('blocksForWorking — рабочие статусы с доски (владелец 13.12.2026)', () => {
    const blocks = blocksForWorking(['prepayed', 'otlozeno', 'novyi-status', 'tender'], DEFAULT_STATUS_BLOCKS);
    it('рабочий из таблицы — в своём блоке', () => {
        expect(blockFor({ statusCode: 'prepayed', map: blocks })).toBe('hot');
        expect(blockFor({ statusCode: 'otlozeno', map: blocks })).toBe('postponed');
    });
    it('без галочки «Рабочий» — вне «Моего дня», хоть и есть в таблице', () => {
        expect(blockFor({ statusCode: 'tender-razmeshen', map: blocks })).toBe('off');
    });
    it('рабочий без блока (новый статус) — в день не идёт; тендер — в «Тендеры»', () => {
        expect(blockFor({ statusCode: 'novyi-status', map: blocks })).toBe('off');
        expect(blockFor({ statusCode: 'tender', map: blocksForWorking(['tender'], DEFAULT_STATUS_BLOCKS) })).toBe('tender');
    });
});

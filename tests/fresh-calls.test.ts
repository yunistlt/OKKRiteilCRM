import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));
vi.mock('@/lib/sync/telphin', () => ({ runTelphinSync: vi.fn() }));

import { talkedCallIds } from '@/lib/calls/fresh-calls';

describe('свежие разговоры менеджера из событий Телфина', () => {
    const rows = [
        // Исходящий Матвеевой (119), разговор был — из живого журнала 14.12.2026.
        { call_id: '07f8aa12ff804f6a9d9c1851505c8cbf', payload: { CallStatus: 'ANSWER', CallerExtension: '12037*119@corp.telphin.ru' } },
        // Входящий из очереди на 119, нога без разговора.
        { call_id: 'aaa', payload: { CallStatus: 'CANCEL', CallerExtension: '12037*002@corp.telphin.ru', CalledExtension: '12037*119@corp.telphin.ru' } },
        // Входящий на 119 с разговором.
        { call_id: 'bbb', payload: { CallStatus: 'ANSWER', CalledExtension: '12037*119@corp.telphin.ru' } },
        // Чужой добавочный 1190 и 108 — не её.
        { call_id: 'ccc', payload: { CallStatus: 'ANSWER', CallerExtension: '12037*1190@corp.telphin.ru' } },
        { call_id: 'ddd', payload: { Duration: '25820002', CallerExtension: '12037*108@corp.telphin.ru' } },
    ];

    it('берёт только её разговоры, id в верхнем регистре как в raw_telphin_calls', () => {
        expect(talkedCallIds(rows, '119')).toEqual(['07F8AA12FF804F6A9D9C1851505C8CBF', 'BBB']);
    });

    it('разговор по длительности без статуса тоже засчитывается', () => {
        expect(talkedCallIds(rows, '108')).toEqual(['DDD']);
    });
});

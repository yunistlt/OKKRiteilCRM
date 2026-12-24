import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/supabase', () => ({ supabase: {} }));

import { pickBotRecording, type RawOutgoing } from '@/lib/sales-rop/voicebot-recordings';

const raw = (to: string, startedAt: string, recordingUrl: string | null): RawOutgoing => ({ to, startedAt, recordingUrl });

describe('запись звонка Василисы', () => {
    const call = { phone: '+7 900 000-00-01', claimedAt: '2026-12-24T06:08:36.164Z', endedAt: '2026-12-24T06:11:34.195Z' };

    it('находит звонок между «взяла» и «закончила», как бы ни был записан номер', () => {
        expect(pickBotRecording({ ...call, phone: '89000000001' }, [raw('79000000001', '2026-12-24T06:08:53+00:00', 'a')])).toBe('a');
    });

    it('не берёт чужой номер и звонок без записи', () => {
        expect(pickBotRecording(call, [
            raw('79000000002', '2026-12-24T06:08:53+00:00', 'чужой'),
            raw('79000000001', '2026-12-24T06:08:53+00:00', null),
        ])).toBeNull();
    });

    it('два звонка на один номер за день: каждому своя запись', () => {
        const raws = [
            raw('74950000003', '2026-12-22T11:31:00+00:00', 'второй'),
            raw('74950000003', '2026-12-22T11:24:40+00:00', 'первый'),
        ];
        expect(pickBotRecording({ phone: '4950000003', claimedAt: '2026-12-22T11:24:34.703Z', endedAt: '2026-12-22T11:25:16.347Z' }, raws)).toBe('первый');
        expect(pickBotRecording({ phone: '4950000003', claimedAt: '2026-12-22T11:30:55.829Z', endedAt: '2026-12-22T11:31:24.303Z' }, raws)).toBe('второй');
    });
});

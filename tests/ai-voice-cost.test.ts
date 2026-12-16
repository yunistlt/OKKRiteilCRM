/** Живой голос Василисы: деньги — за секунды разговора. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({ rate: '0.05' as string | null, rows: [] as any[] }));
vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: () => {
            const q: any = {};
            q.select = () => q;
            q.eq = () => q;
            q.maybeSingle = async () => ({ data: s.rate === null ? null : { per_minute_usd: s.rate }, error: null });
            q.insert = async (row: any) => { s.rows.push(row); return { error: null }; };
            return q;
        },
    },
}));
const { recordAiVoice, voiceCostUsd } = await import('@/lib/ai-usage');

beforeEach(() => { s.rate = '0.05'; s.rows = []; });

describe('стоимость живого голоса', () => {
    it('считает посекундно', () => {
        expect(voiceCostUsd(135, 0.05)).toBe(0.1125);
        expect(voiceCostUsd(0, 0.05)).toBe(0);
    });
    it('пишет расход в журнал Василисе', async () => {
        expect(await recordAiVoice({ agentId: 'vasilisa', model: 'gpt-live-1.1', seconds: 60 })).toBe(0.05);
        expect(s.rows[0]).toMatchObject({ agent_id: 'vasilisa', cost_usd: 0.05 });
    });
    it('цены нет — null, а не «бесплатно»', async () => {
        s.rate = null;
        expect(await recordAiVoice({ agentId: 'vasilisa', model: 'x', seconds: 60 })).toBeNull();
        expect(s.rows).toHaveLength(0);
    });
});

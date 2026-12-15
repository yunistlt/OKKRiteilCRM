import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ status: 'tender' as string, setting: null as string | null }));
const paid = vi.hoisted(() => ({ input: vi.fn(async () => null) }));

vi.mock('@/utils/supabase', () => ({
    supabase: {
        from: (table: string) => {
            const q: any = {
                select: () => q,
                eq: () => q,
                maybeSingle: async () => ({
                    data: table === 'orders' ? { status: state.status } : state.setting ? { value: state.setting } : null,
                }),
            };
            return q;
        },
    },
}));
vi.mock('@/lib/insight-input', () => ({ buildInsightInput: paid.input }));
vi.mock('@/lib/agent-logger', () => ({ logAgentActivity: vi.fn() }));

import { runInsightAnalysisDetailed } from '@/lib/insight-agent';

describe('сводки по тендерам не делаем (владелец 15.12.2026)', () => {
    beforeEach(() => { paid.input.mockClear(); state.setting = null; });

    it.each(['tender', 'dubl-na-tender'])('%s — до модели не доходит', async (status) => {
        state.status = status;
        expect((await runInsightAnalysisDetailed(1)).status).toBe('skipped_status');
        expect(paid.input).not.toHaveBeenCalled();
    });

    it('обычный заказ Анна читает', async () => {
        state.status = 'v-proscete';
        await runInsightAnalysisDetailed(1);
        expect(paid.input).toHaveBeenCalledOnce();
    });

    it('список статусов меняется настройкой', async () => {
        state.status = 'tender';
        state.setting = '["prepayed"]';
        await runInsightAnalysisDetailed(1);
        expect(paid.input).toHaveBeenCalledOnce();
    });
});

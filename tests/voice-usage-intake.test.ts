/** Расход живого голоса, который раньше не попадал в журнал ИИ: РопИИ из ЦУ и тренажёр звонков. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const calls = vi.hoisted(() => [] as any[]);
vi.mock('@/lib/ai-usage', () => ({
    AiAgent: { VASILISA: 'vasilisa', SALES_ANALYST: 'sales_analyst' },
    recordAiVoice: async (o: any) => { calls.push(o); return Number(((o.seconds / 60) * 0.05).toFixed(6)); },
}));
vi.mock('@/lib/training/talk', () => ({ claimTraining: async () => null, finishTraining: async () => true }));

const voice = await import('@/app/api/external/tseh/voice-usage/route');
const training = await import('@/app/api/telphin/training/route');

const post = (url: string, body: unknown, headers: Record<string, string>) =>
    new NextRequest(url, { method: 'POST', body: JSON.stringify(body), headers });

beforeEach(() => {
    calls.length = 0;
    process.env.TSEH_API_KEY = 'k';
    process.env.STT_WORKER_TOKEN = 't';
});

describe('РопИИ: расход голоса из ЦУ', () => {
    it('без ключа — 401 и ничего не пишет', async () => {
        const r = await voice.POST(post('http://x/api/external/tseh/voice-usage', { model: 'gpt-live-1.1', seconds: 60 }, {}));
        expect(r.status).toBe(401);
        expect(calls).toHaveLength(0);
    });
    it('пишет секунды созвона в журнал', async () => {
        const r = await voice.POST(post('http://x/api/external/tseh/voice-usage', { model: 'gpt-live-1.1', seconds: 600 }, { 'x-api-key': 'k' }));
        expect(await r.json()).toEqual({ ok: true, costUsd: 0.5 });
        expect(calls[0]).toMatchObject({ agentId: 'sales_analyst', seconds: 600, purpose: 'ropii_planerka_voice' });
    });
});

describe('тренажёр: расход ИИ-клиента', () => {
    const base = { id: 1, outcome: 'done', seconds: 76, dialog: [] };
    it('пишет секунды GPT, если сервер голоса их прислал', async () => {
        await training.POST(post('http://x/api/telphin/training', { ...base, gpt: { model: 'gpt-live-1.1', seconds: 75 } }, { 'x-worker-token': 't' }));
        expect(calls[0]).toMatchObject({ agentId: 'vasilisa', seconds: 75, purpose: 'talk_training_voice' });
    });
    it('старый сервер без gpt — разговор принимается, расход не пишется', async () => {
        const r = await training.POST(post('http://x/api/telphin/training', base, { 'x-worker-token': 't' }));
        expect(r.status).toBe(200);
        expect(calls).toHaveLength(0);
    });
});

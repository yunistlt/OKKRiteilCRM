import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import vercel from '@/vercel.json';
import { INSIGHT_NIGHT_HOURS_UTC, scoreSourceNeedsInsight } from '@/lib/insight-night';

const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');

describe('сводка Анны — раз в сутки ночью (владелец 21.12.2026)', () => {
    it('крон очереди сводок идёт только в ночном окне', () => {
        const cron = (vercel as any).crons.find((c: any) => c.path === '/api/cron/system-jobs/order-insight-refresh');
        expect(cron).toBeTruthy();
        const [, hours, , , days] = String(cron.schedule).split(' ');
        expect(hours).toBe(`${INSIGHT_NIGHT_HOURS_UTC.from}-${INSIGHT_NIGHT_HOURS_UTC.to}`);
        expect(days).toBe('*');
    });

    it('ночная сверка сводку не заказывает, события — заказывают', () => {
        expect(scoreSourceNeedsInsight('nightly_reconciliation')).toBe(false);
        expect(scoreSourceNeedsInsight('nightly_plan_preview')).toBe(false);
        for (const source of ['order_edit', 'call_match_worker', 'call_semantic_rules_worker', 'external_stt', undefined]) {
            expect(scoreSourceNeedsInsight(source)).toBe(true);
        }
    });

    it('днём модель за сводкой не зовут ни оценка ОКК, ни расшифровка звонка', () => {
        for (const file of ['lib/okk-evaluator.ts', 'lib/transcribe.ts', 'app/api/cron/system-jobs/score-refresh/route.ts']) {
            expect(read(file), file).not.toMatch(/runInsightAnalysis/);
        }
    });
});

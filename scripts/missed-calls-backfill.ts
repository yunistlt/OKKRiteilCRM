/**
 * Разовая проверка назад по пропущенным звонкам (ТЗ владельца 13.12.2026):
 * номера, после пропущенного с которыми «не было ничего» (ни разговора, ни
 * исходящего), — в задачи «перезвонить» сейчас, чтобы их обзвонили.
 * Автообзвон (соседние номера) и мусор отсеиваются.
 *
 * По умолчанию — пробный прогон: ничего не пишет, печатает, что сделал бы.
 *
 *   npx tsx --env-file=.env.local scripts/missed-calls-backfill.ts 2026-11-23 2026-12-13
 *   npx tsx --env-file=.env.local scripts/missed-calls-backfill.ts 2026-11-23 2026-12-13 --apply
 */
import { backfillMissed } from '@/lib/sales-rop/missed-calls';

async function main() {
    const [fromDay = '2026-11-23', toDay = new Date().toISOString().slice(0, 10)] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
    const apply = process.argv.includes('--apply');
    const rows = await backfillMissed({
        from: new Date(`${fromDay}T00:00:00+03:00`).toISOString(),
        to: new Date(`${toDay}T23:59:59+03:00`).toISOString(),
        dryRun: !apply,
    });
    for (const r of rows) {
        const at = new Date(r.at).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
        console.log(`${r.phone}\t${at}\t${r.result}`);
    }
    const by: Record<string, number> = {};
    for (const r of rows) by[r.result] = (by[r.result] || 0) + 1;
    console.log(JSON.stringify({ mode: apply ? 'запись' : 'пробный прогон', numbers: rows.length, by }, null, 1));
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});

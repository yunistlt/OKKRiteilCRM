/**
 * Возвращает в очередь расшифровки звонки, которые помечены «недозвон» / «без записи»,
 * хотя запись у них есть (см. migrations/20261211_call_reopen_when_recording_arrives.sql).
 *
 * Порциями по 200 строк с паузой — у базы слабый диск. Повторный запуск безопасен.
 *
 *   npx tsx scripts/reopen-recorded-no-answer-calls.ts          # только посчитать
 *   npx tsx scripts/reopen-recorded-no-answer-calls.ts --apply  # вернуть в очередь
 */
import postgres from 'postgres';
import * as dotenv from 'dotenv';

dotenv.config({ path: process.env.ENV_FILE || '.env.local' });

const BATCH = 200;
const PAUSE_MS = 1500;

async function main() {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url) throw new Error('Нет DATABASE_URL / POSTGRES_URL');
    const apply = process.argv.includes('--apply');
    const sql = postgres(url, { max: 1 });

    const [{ n }] = await sql`
        select count(*)::int n from raw_telphin_calls
        where transcription_status in ('no_answer', 'no_recording')
          and recording_url is not null and transcript is null`;
    console.log(`Звонков с записью, помеченных «недозвон»/«без записи»: ${n.toLocaleString('ru-RU')}`);

    if (!apply) {
        await sql.end();
        return;
    }

    let total = 0;
    for (;;) {
        const rows = await sql`
            update raw_telphin_calls set transcription_status = 'pending'
            where telphin_call_id in (
                select telphin_call_id from raw_telphin_calls
                where transcription_status in ('no_answer', 'no_recording')
                  and recording_url is not null and transcript is null
                order by started_at desc
                limit ${BATCH}
            )
            returning 1`;
        total += rows.length;
        console.log(`  возвращено в очередь: ${total.toLocaleString('ru-RU')}`);
        if (rows.length < BATCH) break;
        await new Promise((r) => setTimeout(r, PAUSE_MS));
    }
    await sql.end();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});

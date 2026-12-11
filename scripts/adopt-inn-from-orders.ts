/**
 * Разовый перенос в карточки клиентов ИНН и реквизитов, которые карточка
 * показывает из заказа (11.12.2026, по слову Андрея). Логика — та же, что при
 * сохранении заказа: `adoptRequisitesFromOrder`. По одной карточке с паузой;
 * при медленном ответе базы — остановка.
 */
import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
import postgres from 'postgres';


const PAUSE_MS = 250;
const STOP_MS = Number(process.env.STOP_MS || 5000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const { adoptRequisitesFromOrder } = await import('@/lib/own-crm/client-requisites');
    const sql = postgres(process.env.DATABASE_URL!, { ssl: 'require', max: 1 });
    const rows = await sql`
        select distinct (o.customer->>'id')::bigint as id
        from orders o join clients c on c.id::text = o.customer->>'id'
        where o.contragent->>'INN' is not null and (c.inn is null or c.inn = '') and c.merged_into is null
        order by 1`;
    await sql.end();
    console.log('кандидатов:', rows.length);

    const stat = { done: 0, refused: 0, skipped: 0, failed: 0 };
    const refusals: string[] = [];
    const skip = new Set(String(process.env.SKIP_IDS || '').split(',').filter(Boolean));
    for (const [i, { id }] of rows.entries()) {
        if (skip.has(String(id))) continue;
        const t = Date.now();
        try {
            const r = await adoptRequisitesFromOrder(id, 'Система: ИНН перенесён из заказа');
            if (r.inn) stat.done++;
            else if (r.problem) { stat.refused++; refusals.push(`${id}\t${r.problem}`); }
            else stat.skipped++;
        } catch (e: any) {
            stat.failed++;
            refusals.push(`${id}\tОШИБКА ${e?.message}`);
        }
        const took = Date.now() - t;
        if (took > STOP_MS) { console.log(`стоп: карточка ${id} шла ${took} мс`); break; }
        if (i % 100 === 0) console.log(i, JSON.stringify(stat), `${took} мс`);
        await sleep(PAUSE_MS);
    }
    console.log('итог', JSON.stringify(stat));
    require('fs').writeFileSync(process.env.OUT || 'adopt-refusals.tsv', refusals.join('\n'));
})();

/**
 * Дозаполнить поисковую строку заказов «Доп. телефоном (2)» и «(3)» —
 * после миграции 20261215_orders_search_extra_phones_and_code.sql (доработка 110).
 *
 * Порциями по 50 с паузой: у базы слабый диск, массовая правка одной командой
 * запрещена. Повторный запуск берёт только то, чего в строке ещё нет.
 *
 *   node scripts/backfill-extra-phones-search.mjs [путь к .env.local]
 */
import { createRequire } from 'module';
import { config } from 'dotenv';

config({ path: process.argv[2] || '.env.local' });
const { Client } = createRequire(import.meta.url)('pg');
const db = new Client({ connectionString: process.env.DATABASE_URL || process.env.POSTGRES_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

const missing = (col) => `(length(regexp_replace(coalesce(${col}, ''), '\\D', '', 'g')) >= 6
    AND position(regexp_replace(${col}, '\\D', '', 'g') in coalesce(search_text, '')) = 0)`;
const { rows } = await db.query(
    `SELECT id FROM orders WHERE (dop_telefon2 IS NOT NULL OR dop_telefon3 IS NOT NULL)
        AND (${missing('dop_telefon2')} OR ${missing('dop_telefon3')}) ORDER BY id DESC`,
);
console.log(`К дозаполнению: ${rows.length}`);
for (let i = 0; i < rows.length; i += 50) {
    const ids = rows.slice(i, i + 50).map((r) => r.id);
    await db.query('UPDATE orders SET search_text = search_text WHERE id = ANY($1::bigint[])', [ids]);
    await new Promise((r) => setTimeout(r, 400));
}
console.log('Готово');
await db.end();

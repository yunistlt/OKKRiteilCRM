/**
 * Одно юрлицо — одна карточка, с ИНН в самой карточке.
 *
 * У старых карточек из RetailCRM ИНН жил в заказах, а не в карточке, и на одну
 * компанию набиралось по нескольку карточек (на 11.12.2026 — 811 групп). Здесь
 * три шага, все — тем же кодом, что и кнопка «Объединить»:
 *
 *   1. доделать прошлые слияния: заказы и контакты, оставшиеся на слитых
 *      карточках, — на главную;
 *   2. слить карточки одного ИНН (ИНН карточки, а если его нет — единственный
 *      верный ИНН из её заказов);
 *   3. вписать ИНН из заказов в карточку, где его нет.
 *
 * Не трогаем и выводим списком: карточки, в заказах которых разные ИНН, и
 * ИНН с неверными контрольными цифрами.
 *
 *   npx tsx scripts/merge-clients-by-order-inn.ts                  — пробный прогон
 *   npx tsx scripts/merge-clients-by-order-inn.ts --apply [--limit=20] [--report=путь.csv]
 *
 * Пишет порциями: пауза между группами, остановка, если база замедлилась
 * (закон 16.10.2026 — у базы слабый диск).
 */
import { config } from 'dotenv';
import postgres from 'postgres';
import { writeFileSync } from 'fs';

config({ path: '.env.local' });

const ACTOR = 'перенос ИНН из заказов (скрипт)';
const arg = (name: string): string | null =>
    process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');

type Card = { id: string; name: string; cardInn: string; orderInns: string[]; legalNames: string[]; orders: number; rawInn: string };

/**
 * Значимые слова названия: без формы собственности и кавычек.
 * Регулярка с флагом `u` и явной кириллицей — `\w` кириллицу не видит.
 */
const STOP = new Set(['ооо', 'ао', 'пао', 'зао', 'оао', 'ип', 'общество', 'ограниченной', 'ответственностью',
    'акционерное', 'публичное', 'закрытое', 'открытое', 'индивидуальный', 'предприниматель', 'компания',
    'группа', 'компаний', 'торговый', 'дом', 'нпп', 'нпк', 'научно', 'производственное', 'производственная',
    'предприятие', 'фгуп', 'гуп', 'муп', 'филиал', 'ltd', 'llc']);
const words = (name: string): string[] =>
    (name.toLowerCase().replace(/ё/g, 'е').match(/[а-яa-z0-9]+/gu) ?? []).filter((w) => w.length > 2 && !STOP.has(w));

/** Названия про одну компанию: есть общее слово (или одно входит в другое). */
function sameCompany(a: string[], b: string[]): boolean {
    const wa = a.flatMap(words);
    const wb = b.flatMap(words);
    if (!wa.length || !wb.length) return true; // сравнить не с чем — решает ИНН
    return wa.some((x) => wb.some((y) => x === y || (x.length > 3 && y.includes(x)) || (y.length > 3 && x.includes(y))));
}
type Skip = { id: string; name: string; reason: string; detail: string };

async function main() {
    const apply = process.argv.includes('--apply');
    const limit = Number(arg('limit') ?? Infinity);
    const reportPath = arg('report');
    const { mergeClients, fillCardInn, isValidInn } = await import('../lib/own-crm/merge-clients');

    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url) throw new Error('Нет DATABASE_URL в .env.local');
    const sql = postgres(url, { max: 1, ssl: 'require' });

    // ── 1. Хвосты прошлых слияний ────────────────────────────────────────
    const leftovers = await sql<{ id: string; root: string; orders: number; contacts: number }[]>`
        with recursive chain as (
            select id, merged_into as root from clients where merged_into is not null
            union all
            select ch.id, c.merged_into from chain ch join clients c on c.id = ch.root where c.merged_into is not null
        ), roots as (
            select distinct on (ch.id) ch.id, ch.root from chain ch
            join clients c on c.id = ch.root where c.merged_into is null
        )
        select r.id::text, r.root::text,
               (select count(*)::int from orders o where o.customer_id = r.id) as orders,
               (select count(*)::int from client_contacts cc where cc.client_id = r.id
                   and not exists (select 1 from client_contacts m where m.client_id = r.root and m.contact_id = cc.contact_id)) as contacts
          from roots r`;
    const tails = leftovers.filter((t) => t.orders > 0 || t.contacts > 0);

    // ── 2–3. Группы по ИНН ──────────────────────────────────────────────
    // Один проход по заказам, а не подзапрос на каждую карточку: у базы слабый диск.
    const rows = await sql<{ id: string; name: string; raw_inn: string | null; order_inns: string[] | null; legal_names: string[] | null; orders: number }[]>`
        with oi as (
            select customer_id,
                   array_agg(distinct regexp_replace(contragent->>'INN', '[^0-9]', '', 'g')) as order_inns,
                   array_agg(distinct contragent->>'legalName') filter (where coalesce(contragent->>'legalName', '') <> '') as legal_names,
                   count(*)::int as orders
              from orders
             where customer_id is not null and coalesce(contragent->>'INN', '') <> ''
             group by customer_id
        )
        select c.id::text,
               coalesce(nullif(c.company_name, ''), nullif(c."legalName", ''), nullif(trim(concat_ws(' ', c.last_name, c.first_name)), ''), 'без названия') as name,
               c.inn as raw_inn,
               oi.order_inns,
               oi.legal_names,
               coalesce(oi.orders, c.orders_count, 0)::int as orders
          from clients c
          left join oi on oi.customer_id = c.id
         where c.merged_into is null
           and (coalesce(trim(c.inn), '') <> '' or oi.customer_id is not null)`;

    const skips: Skip[] = [];
    const cards: Card[] = [];
    for (const r of rows) {
        const rawInn = String(r.raw_inn ?? '').trim();
        const cardInn = digits(rawInn);
        const found = Array.from(new Set((r.order_inns ?? []).map(digits).filter(Boolean)));
        const valid = Array.from(new Set(found.filter((i) => isValidInn(i))));
        const invalid = found.filter((i) => !isValidInn(i));

        if (rawInn && !isValidInn(cardInn)) {
            skips.push({ id: r.id, name: r.name, reason: 'ИНН в карточке с ошибкой', detail: rawInn });
            continue;
        }
        if (!rawInn && invalid.length && !valid.length) {
            skips.push({ id: r.id, name: r.name, reason: 'ИНН в заказах с ошибкой', detail: invalid.join(' ') });
            continue;
        }
        if (!rawInn && valid.length > 1) {
            skips.push({ id: r.id, name: r.name, reason: 'в заказах разные ИНН', detail: valid.join(' ') });
            continue;
        }
        cards.push({ id: r.id, name: r.name, cardInn: rawInn ? cardInn : '', orderInns: valid, legalNames: (r.legal_names ?? []).filter(Boolean), orders: r.orders, rawInn });
    }

    const groups = new Map<string, Card[]>();
    for (const card of cards) {
        const key = card.cardInn || card.orderInns[0];
        if (!key) continue;
        groups.set(key, [...(groups.get(key) ?? []), card]);
    }

    type Plan = { inn: string; main: Card; dups: Card[]; fillInn: boolean };
    const plans: Plan[] = [];
    for (const [inn, list] of groups) {
        // Главная — та, где ИНН уже стоит в карточке (его вносил человек);
        // среди равных — с большим числом заказов, затем старшая.
        const sorted = [...list].sort((a, b) =>
            Number(!!b.cardInn) - Number(!!a.cardInn)
            || Number(b.rawInn === b.cardInn) - Number(a.rawInn === a.cardInn)
            || b.orders - a.orders || Number(a.id) - Number(b.id));
        const [main, ...rest] = sorted;
        // Сливаем только то, что и по названию та же компания. Иначе ИНН мог
        // попасть не в ту карточку (у «Департамента городского хозяйства»
        // стоял ИНН «Озон Фарм») — такое разбирает человек.
        const mainNames = [main.name, ...main.legalNames];
        const dups: Card[] = [];
        for (const d of rest) {
            if (sameCompany(mainNames, [d.name, ...d.legalNames])) dups.push(d);
            else skips.push({ id: d.id, name: d.name, reason: `название не совпадает с главной №${main.id} «${main.name}»`, detail: inn });
        }
        // ИНН из заказов вписываем, только если название карточки похоже на
        // юрлицо в заказах: заказ мог быть оплачен посредником.
        const fillInn = !main.cardInn && sameCompany([main.name], main.legalNames);
        if (!main.cardInn && !fillInn) {
            skips.push({ id: main.id, name: main.name, reason: `в заказах другое юрлицо: ${main.legalNames.join(', ')}`, detail: inn });
        }
        if (dups.length && !main.cardInn && !fillInn) continue; // без опоры не сливаем
        if (dups.length || fillInn) plans.push({ inn, main, dups, fillInn });
    }
    plans.sort((a, b) => b.dups.length - a.dups.length || a.inn.localeCompare(b.inn));

    const mergesTotal = plans.reduce((n, p) => n + p.dups.length, 0);
    console.log(`Хвосты прошлых слияний: ${tails.length} карточек (заказов ${tails.reduce((n, t) => n + t.orders, 0)}, контактов ${tails.reduce((n, t) => n + t.contacts, 0)})`);
    console.log(`Групп одного ИНН с дублями: ${plans.filter((p) => p.dups.length).length}, карточек к слиянию: ${mergesTotal}`);
    console.log(`ИНН впишется в карточек: ${plans.filter((p) => p.fillInn).length}`);
    const byReason = skips.reduce<Record<string, number>>((acc, s) => {
        const reason = s.reason.replace(/ №.*| ».*|: .*/s, '');
        return { ...acc, [reason]: (acc[reason] ?? 0) + 1 };
    }, {});
    console.log('Не трогаем:', byReason);

    if (reportPath) {
        const esc = (v: unknown) => { const t = String(v ?? ''); return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
        const lines = ['ИНН;действие;главная карточка;название главной;карточка;название;заказов;причина'];
        for (const p of plans) {
            if (p.fillInn) lines.push([p.inn, 'вписать ИНН', p.main.id, p.main.name, p.main.id, p.main.name, p.main.orders, ''].map(esc).join(';'));
            for (const d of p.dups) lines.push([p.inn, 'слить в главную', p.main.id, p.main.name, d.id, d.name, d.orders, ''].map(esc).join(';'));
        }
        for (const s of skips) lines.push([s.detail, 'не трогаем', '', '', s.id, s.name, '', s.reason].map(esc).join(';'));
        writeFileSync(reportPath, '﻿' + lines.join('\n'));
        console.log(`Отчёт: ${reportPath}`);
    }

    if (!apply) {
        console.log('\nЭто пробный прогон. Повторите с --apply.');
        await sql.end();
        return;
    }

    // ── Запись: порциями, с остановкой при замедлении ──────────────────
    let slow = 0;
    const timed = async (label: string, fn: () => Promise<unknown>) => {
        const started = Date.now();
        try {
            await fn();
        } catch (e: any) {
            console.log(`  ✗ ${label}: ${e.message}`);
        }
        const ms = Date.now() - started;
        slow = ms > 15_000 ? slow + 1 : 0;
        if (slow >= 2) throw new Error(`База отвечает медленно (${ms} мс) — останавливаюсь, продолжить позже тем же запуском.`);
        await sleep(Math.min(2_000, 200 + ms));
    };

    for (const t of tails) {
        await timed(`хвост карточки №${t.id}`, async () => {
            await mergeClients(t.root, t.id, ACTOR, { stampRequisites: false, finishMerged: true });
            console.log(`  ✓ хвост №${t.id} → №${t.root}`);
        });
    }

    let done = 0;
    for (const p of plans) {
        if (done >= limit) break;
        await timed(`ИНН ${p.inn}`, async () => {
            for (const d of p.dups) await mergeClients(p.main.id, d.id, ACTOR, { stampRequisites: false });
            if (p.fillInn) await fillCardInn(p.main.id, p.inn, ACTOR);
            console.log(`  ✓ ${p.inn} «${p.main.name}» №${p.main.id}: слито ${p.dups.length}${p.fillInn ? ', ИНН вписан' : ''}`);
        });
        done += 1;
    }

    console.log(`\nГотово: групп ${done} из ${plans.length}.`);
    await sql.end();
}

main().catch((e) => {
    console.error(e.message);
    process.exit(1);
});

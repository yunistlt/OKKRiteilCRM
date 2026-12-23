/**
 * «Письмо без ответа» в утреннем плане: чтение без потерь.
 *
 * Случай Ирины Гордеевой, 23.12.2026, заказ 900826: клиент написал 09.12, она
 * ответила в тот же день, а план через две недели поставил «клиент написал и
 * ответа не получил». Правило просило у базы 3 000 последних исходящих писем,
 * база молча отдавала тысячу — ответы старше десяти дней выпадали, и с 16.12
 * больше половины таких задач были ложными (18 из 30).
 *
 * Поэтому: страницы читаем до конца, а ответы ищем по номерам заказов, у
 * которых есть письмо клиента, — не среди «последних N» писем отдела.
 */

type Page<T> = { data: T[] | null; error: { message: string } | null };

/** REST отдаёт не больше тысячи строк за запрос и молчит об этом — читаем до конца. */
export async function readAllPages<T>(
    page: (from: number, to: number) => PromiseLike<Page<T>>,
    what: string,
    pageSize = 1000,
): Promise<T[]> {
    const out: T[] = [];
    for (let from = 0; ; from += pageSize) {
        const { data, error } = await page(from, from + pageSize - 1);
        // Обрезанный список ответов = ложные задачи, поэтому ошибку не глотаем.
        if (error) throw new Error(`${what} не загрузились: ${error.message}`);
        const rows = data ?? [];
        out.push(...rows);
        if (rows.length < pageSize) return out;
    }
}

/** Списки для `in (...)` — частями, чтобы адрес запроса не разрастался. */
export function chunks<T>(list: T[], size = 200): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
}

export type LastLetter = { number: string; receivedAt: string; subject: string | null };

/** Последнее письмо клиента по каждому заказу. */
export function lastLetters(rows: Array<{ number: unknown; receivedAt: unknown; subject?: unknown }>): LastLetter[] {
    const last = new Map<string, LastLetter>();
    for (const row of rows) {
        const number = String(row.number ?? '').trim();
        const at = new Date(String(row.receivedAt ?? '')).getTime();
        if (!number || !Number.isFinite(at)) continue;
        const seen = last.get(number);
        if (!seen || new Date(seen.receivedAt).getTime() < at) {
            last.set(number, { number, receivedAt: String(row.receivedAt), subject: row.subject ? String(row.subject) : null });
        }
    }
    return Array.from(last.values());
}

/** Письма, после которых мы клиенту ничего не отправили. */
export function withoutReply(letters: LastLetter[], sent: Array<{ number: unknown; at: unknown }>): LastLetter[] {
    const lastOut = new Map<string, number>();
    for (const s of sent) {
        const number = String(s.number ?? '').trim();
        const ms = new Date(String(s.at ?? '')).getTime();
        if (!number || !Number.isFinite(ms)) continue;
        if ((lastOut.get(number) ?? 0) < ms) lastOut.set(number, ms);
    }
    return letters.filter((l) => (lastOut.get(l.number) ?? 0) <= new Date(l.receivedAt).getTime());
}

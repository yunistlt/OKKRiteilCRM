/**
 * Наши УПД по заказу из Диадока (владелец 24.12.2026).
 *
 * К Диадоку подключён только ЦехУспех: он раз в полчаса забирает документы и
 * кладёт их в свой заказ. Мы спрашиваем у него готовое — когда человек открыл
 * «Файлы» заказа, без фонового опроса.
 */
export type OrderUpd = { name: string; status: string };

/** null — узнать не удалось; пустой список — УПД по заказу нет. */
export async function loadOrderUpd(orderNumber: string): Promise<OrderUpd[] | null> {
    const url = process.env.TSEH_API_URL;
    const key = process.env.TSEH_API_KEY;
    if (!url || !key) return null;
    try {
        const res = await fetch(
            `${url.replace(/\/$/, '')}/api/external/okk/orders/${encodeURIComponent(orderNumber)}/upd`,
            { headers: { 'X-Api-Key': key }, cache: 'no-store', signal: AbortSignal.timeout(8_000) },
        );
        if (!res.ok) return null;
        const body = (await res.json()) as { documents?: Array<{ name?: unknown; status?: unknown }> };
        if (!Array.isArray(body.documents)) return null;
        return body.documents
            .map((d) => ({ name: String(d.name ?? '').trim(), status: String(d.status ?? '').trim() }))
            .filter((d) => d.name && d.status);
    } catch {
        return null;
    }
}

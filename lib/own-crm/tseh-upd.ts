/**
 * Документы заказа из Диадока: УПД, договоры, счета, акты — наши и от клиента
 * (владелец 24.12.2026; все типы — 28.12.2026).
 *
 * К Диадоку подключён только ЦехУспех: он раз в полчаса забирает документы и
 * кладёт их в свой заказ. Мы спрашиваем у него готовое — когда человек открыл
 * «Файлы» заказа, без фонового опроса.
 */
export type OrderUpd = {
    /** Номер файла в ЦехУспехе; null — старая сборка ЦехУспеха, файл не открыть. */
    id: number | null;
    name: string;
    /** Расширение: договор приходит и docx, и сканом. У УПД — всегда pdf. */
    ext: string;
    status: string;
};

/** null — узнать не удалось; пустой список — документов по заказу нет. */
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
        const body = (await res.json()) as { documents?: Array<{ id?: unknown; name?: unknown; ext?: unknown; status?: unknown }> };
        if (!Array.isArray(body.documents)) return null;
        return body.documents
            .map((d) => ({
                id: Number.isInteger(d.id) && Number(d.id) > 0 ? Number(d.id) : null,
                name: String(d.name ?? '').trim(),
                ext: String(d.ext ?? 'pdf').trim().toLowerCase(),
                status: String(d.status ?? '').trim(),
            }))
            .filter((d) => d.name && d.status);
    } catch {
        return null;
    }
}

/** Сам файл документа. Принадлежность заказу проверяет ЦехУспех; null — документа нет или связь пропала. */
export async function loadOrderUpdFile(orderNumber: string, fileId: number): Promise<Uint8Array<ArrayBuffer> | null> {
    const url = process.env.TSEH_API_URL;
    const key = process.env.TSEH_API_KEY;
    if (!url || !key) return null;
    try {
        const res = await fetch(
            `${url.replace(/\/$/, '')}/api/external/okk/orders/${encodeURIComponent(orderNumber)}/upd/${fileId}`,
            { headers: { 'X-Api-Key': key }, cache: 'no-store', signal: AbortSignal.timeout(20_000) },
        );
        return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
    } catch {
        return null;
    }
}

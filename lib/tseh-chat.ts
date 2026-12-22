/**
 * Сообщение сотруднику в чат ЦехУспеха (владелец 22.12.2026). Дверь та же, что у
 * заказов, — внешний API ЦехУспеха с нашим ключом; уходит от учётки Claude.
 * Повтор с тем же requestId второго сообщения не создаёт.
 */
export async function sendTsehChat(p: {
    /** Название общего чата или фамилия сотрудника, как в ЦехУспехе. В общем чате должна состоять учётка Claude. */
    recipient: string;
    text: string;
    requestId: string;
    /** Наш номер заказа: ЦехУспех приложит ссылку на карточку, если такой заказ у него есть. */
    orderNumber?: string | null;
}): Promise<{ ok: boolean; error?: string }> {
    const url = process.env.TSEH_API_URL;
    const key = process.env.TSEH_API_KEY;
    if (!url || !key) return { ok: false, error: 'связь с ЦехУспехом не настроена' };
    try {
        const res = await fetch(`${url.replace(/\/$/, '')}/api/external/okk/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Api-Key': key },
            body: JSON.stringify({ recipient: p.recipient, text: p.text, requestId: p.requestId, orderNumber: p.orderNumber ?? null }),
            signal: AbortSignal.timeout(10_000),
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        return res.ok && body.ok === true ? { ok: true } : { ok: false, error: body.error || `ЦехУспех ответил ${res.status}` };
    } catch (e: any) {
        return { ok: false, error: `связь с ЦехУспехом: ${e?.message ?? 'ошибка'}` };
    }
}

// Вернувшийся посетитель оставил контакты — сессию надо снова отдать ловцу лидов.
//
// Крон ловца (app/api/cron/lead-catcher) берёт только сессии с is_lead_created = false, и он же
// закрывает этим флагом «тихие» сессии без контактов старше трёх дней. Сессия у посетителя одна
// на visitor_id: человек возвращается через неделю, оставляет телефон — has_contacts становится
// true, но флаг остаётся true, и заказ не создаётся никогда. За 60 дней до 08.12.2026 так
// потерялись все 5 заявок на звонок из сессий старше суток (4 реальных клиента), при 32 из 32
// созданных заказах для свежих сессий.
//
// Открывать можно не всегда: тот же флаг — «замок» крона на время обработки (инцидент
// 02.09.2026: один чат = 10 заказов). Поэтому открываем только в случае, когда крон заведомо
// не работает с сессией: контактов раньше не было и UTM-кампании заказа нет — такие сессии крон
// не выбирает вовсе. Сессию, где контакты уже были, не трогаем: по флагу нельзя отличить
// «закрыта» от «обрабатывается прямо сейчас», для этого нужен отдельный замок.

export type LeadSessionState = {
    is_lead_created?: boolean | null;
    has_contacts?: boolean | null;
    crm_order_id?: number | string | null;
    crm_order_number?: string | null;
    utm_campaign?: string | null;
};

/** session — состояние ДО текущего запроса (has_contacts ещё прежний). */
export function shouldReopenSessionForLead(session: LeadSessionState | null | undefined): boolean {
    if (!session || !session.is_lead_created) return false;
    if (session.crm_order_id || session.crm_order_number) return false; // заказ есть — второй не создаём
    return !session.has_contacts && !session.utm_campaign;
}

type SupabaseLike = { from: (table: string) => any };

export async function reopenSessionForLead(supabase: SupabaseLike, sessionId: string): Promise<void> {
    const { error } = await supabase
        .from('widget_sessions')
        .update({ is_lead_created: false })
        .eq('id', sessionId)
        .eq('is_lead_created', true)
        .is('crm_order_id', null)
        .is('crm_order_number', null);
    if (error) console.error(`[lead-catcher] session ${sessionId}: reopen failed`, error);
}

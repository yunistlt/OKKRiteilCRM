/**
 * Свежий разговор — в базу сразу, а не через две минуты.
 *
 * Как было (Матвеева, 14.12.2026): менеджер поговорила, написала комментарий,
 * поставила дату — и сидела ждала кнопку «Дальше». Разговор ОКК видел только
 * через 1,5–3 минуты: звонки забираются из Телфина опросом раз в 2 минуты,
 * привязка к заказу — отдельным кроном раз в минуту, экран — раз в 20 секунд.
 * Сам Телфин отдаёт звонок через 4–13 секунд после отбоя (сверено по журналу
 * событий 14.12.2026), то есть ждали мы себя, а не его.
 *
 * Как стало: о конце разговора Телфин сообщает событием `hangup` сразу
 * (`telphin_webhook_log`). При обновлении «Моего дня» смотрим, есть ли
 * законченный разговор последних минут, которого ещё нет в базе или который
 * ещё не привязан, — и только тогда забираем звонки из Телфина тем же синком,
 * что и крон, и привязываем тем же правилом (`bindCallStrict`). Привязку
 * потом повторит крон — она идемпотентна, и всё, что он делает после неё
 * (расшифровка, пересчёт заказа), остаётся на нём.
 *
 * Нагрузка (ЗАКОН): проверка — два лёгких запроса (добавочный менеджера и
 * события по индексу `received_at`) на обновление экрана (люди × 3 в минуту);
 * дальше — только звонки этого менеджера, обычно один-два. Синк — только когда есть
 * недостающий разговор, не чаще раза в 15 секунд на всю систему и не
 * параллельно с кроновым синком (общий замок).
 */
import { supabase } from '@/utils/supabase';
import { bindCallStrict } from '@/lib/call-binding';
import { isClientDevManager } from '@/lib/client-dev-managers';
import { bindFreshCallsToPlan } from '@/lib/own-crm/client-loose-calls';
import { releaseRuntimeSyncLock, tryAcquireRuntimeSyncLock } from '@/lib/runtime-sync-locks';
import { runTelphinSync } from '@/lib/sync/telphin';

/** Насколько свежий разговор догоняем: дальше справится обычный опрос. */
const FRESH_MINUTES = 10;
/** Чаще не ходим в Телфин, сколько бы экранов ни обновлялось. */
const SYNC_THROTTLE_SECONDS = 15;
/** Тот же замок, что у кронового синка: два синка разом не нужны. */
const FALLBACK_LOCK_KEY = 'sync.telphin_fallback';

/**
 * Разговоры менеджера, закончившиеся за последние минуты (по событию Телфина).
 * Добавочный стоит в `CallerExtension` или `CalledExtension` как «12037*119@…».
 */
export function talkedCallIds(rows: Array<{ call_id?: string | null; payload?: any }>, extension: string): string[] {
    const ids = new Set<string>();
    const mine = new RegExp(`\\*${extension.replace(/\D/g, '')}@`);
    for (const r of rows) {
        const p = r.payload ?? {};
        if (!mine.test(String(p.CallerExtension ?? '')) && !mine.test(String(p.CalledExtension ?? ''))) continue;
        const talked = String(p.CallStatus ?? p.call_status ?? '').toUpperCase() === 'ANSWER'
            || Number(p.Duration ?? p.duration ?? 0) > 0;
        if (talked && r.call_id) ids.add(String(r.call_id).toUpperCase());
    }
    return Array.from(ids);
}

async function loadRaw(ids: string[]) {
    const { data } = await supabase
        .from('raw_telphin_calls')
        .select('telphin_call_id, started_at, direction, from_number, to_number, from_number_normalized, to_number_normalized')
        .in('telphin_call_id', [...ids, ...ids.map((x) => x.toLowerCase())]);
    return (data ?? []) as any[];
}

/** Забрать звонки из Телфина сейчас, если никто этого только что не делал. */
export async function syncNow(): Promise<boolean> {
    const holder = `telphin-on-demand:${Date.now()}`;
    // Замок-ограничитель не отпускаем: он сам истечёт через 15 секунд.
    if (!(await tryAcquireRuntimeSyncLock({ lockKey: 'sync.telphin_on_demand', holder, ttlSeconds: SYNC_THROTTLE_SECONDS }))) return false;
    if (!(await tryAcquireRuntimeSyncLock({ lockKey: FALLBACK_LOCK_KEY, holder, ttlSeconds: 60 }))) return false;
    try {
        const res = await runTelphinSync();
        return Boolean(res.success);
    } finally {
        await releaseRuntimeSyncLock({ lockKey: FALLBACK_LOCK_KEY, holder }).catch(() => undefined);
    }
}

/**
 * Догнать свежие разговоры: забрать из Телфина и привязать к заказу.
 * Сбой здесь экран не роняет — тогда разговор догонит обычный опрос.
 */
export async function catchUpFreshCalls(managerId: number, now: Date = new Date()): Promise<void> {
    try {
        const { data: manager } = await supabase.from('managers').select('telphin_extension').eq('id', managerId).maybeSingle();
        const extension = String((manager as any)?.telphin_extension ?? '').replace(/\D/g, '');
        if (!extension) return;
        const since = new Date(now.getTime() - FRESH_MINUTES * 60e3).toISOString();
        const { data: events } = await supabase
            .from('telphin_webhook_log')
            .select('call_id, payload')
            .eq('phase', 'ended')
            .gte('received_at', since)
            .limit(500);
        const ids = talkedCallIds((events ?? []) as any[], extension);
        if (!ids.length) return;

        const { data: bound } = await supabase
            .from('call_order_matches')
            .select('telphin_call_id')
            .in('telphin_call_id', [...ids, ...ids.map((x) => x.toLowerCase())])
            .neq('match_type', 'ai_suggested');
        const boundIds = new Set(((bound ?? []) as any[]).map((b) => String(b.telphin_call_id).toUpperCase()));
        const open = ids.filter((id) => !boundIds.has(id));
        if (!open.length) return;

        let raw = await loadRaw(open);
        if (raw.length < open.length && (await syncNow())) raw = await loadRaw(open);

        // Только его звонки последних минут, не привязанные: обычно один-два.
        // Менеджер развития работает с клиентом, а не с заказом: сначала ищем
        // клиента в его плане (набрал с телефона, а не из карточки).
        const toClient = await isClientDevManager(managerId)
            ? await bindFreshCallsToPlan(raw, managerId, new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 10))
            : new Set<string>();
        for (const call of raw) if (!toClient.has(String(call.telphin_call_id).toUpperCase())) await bindCallStrict(call);
    } catch (e: any) {
        console.warn('[fresh-calls] свежий разговор не догнали, догонит опрос:', e?.message);
    }
}

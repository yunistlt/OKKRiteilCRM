/**
 * Телефон менеджера не принял звонок.
 *
 * «Позвонить» в ОКК — обратный вызов: Телфин сначала звонит на добавочный
 * менеджера и только после ответа набирает клиента. Если свой телефон занят,
 * сбросил или не ответил, клиенту никто не звонил. 15.12.2026 так пропало 29
 * попыток Ярослава подряд: ОКК показывала «Звоним…», а люди думали, что
 * недозвон — у клиента.
 *
 * Здесь: правило «кто не взял трубку», понятный текст для менеджера и
 * предупреждение владельцу после трёх неудач подряд (Telegram владельцу и
 * строка `system_alerts`). В звонки клиенту такие попытки не идут: у них нет
 * номера клиента, `own_calls_for_period` их отбрасывает.
 */
import { supabase } from '@/utils/supabase';
import { ownerTelegramChatId, sendTelegramMessage } from '@/lib/telegram';

export type OwnPhoneReason = 'busy' | 'no_answer' | 'offline';

/** Сколько неудач подряд по своему телефону — уже повод сказать владельцу. */
export const OWN_PHONE_ALERT_STREAK = 3;
export const OWN_PHONE_ALERT_PREFIX = 'own_phone:';
const REFUSED_EVENT = 'call_refused';

/** Обратный вызов, в котором не ответил сам менеджер. Иначе — null. */
export function ownPhoneFailure(payload: any): OwnPhoneReason | null {
    const legs = Array.isArray(payload?.cdr) ? payload.cdr : [];
    if (!payload?.callback || !legs.length) return null;
    // До клиента дошли, если есть нога не на добавочный («12037*143»).
    const own = legs.every((leg: any) => String(leg?.dest_number ?? '').includes('*') && Number(leg?.duration ?? 0) === 0);
    if (!own || Number(payload.duration ?? 0) > 0) return null;

    const cause = String(legs[legs.length - 1]?.hangup_cause ?? payload.hangup_cause ?? '');
    if (cause === 'USER_BUSY' || cause === 'CALL_REJECTED') return 'busy';
    if (cause === 'UNALLOCATED_NUMBER' || cause === 'USER_NOT_REGISTERED' || cause === 'SUBSCRIBER_ABSENT') return 'offline';
    return 'no_answer';
}

export function ownPhoneText(reason: OwnPhoneReason, extension?: string | null): string {
    const ext = extension ? ` (добавочный ${extension})` : '';
    const check = {
        busy: 'Он занят или сбросил вызов. Проверьте в Linphone: не висит ли старый разговор и не включён ли «Не беспокоить».',
        no_answer: 'Он звонил, но трубку не подняли. Сначала звонит ваш телефон: нажмите «Ответить» в Linphone, после этого ОКК наберёт клиента.',
        offline: 'Он не в сети. Откройте Linphone и дождитесь, пока он подключится.',
    }[reason];
    return `Ваш телефон${ext} не принял звонок — клиенту не звонили. ${check}`;
}

/** Отказ до набора: телефон не в сети, добавочный не указан. Это не сбой ОКК. */
export class OwnPhoneProblem extends Error {
    constructor(message: string, readonly extension: string | null) {
        super(message);
    }
}

/** Сколько последних попыток подряд сорвались на своём телефоне. Список — свежие сверху. */
export function failureStreak(attempts: Array<{ failed: boolean }>): number {
    const firstGood = attempts.findIndex((a) => !a.failed);
    return firstGood === -1 ? attempts.length : firstGood;
}

const dayStartIso = (now: Date) => {
    const day = new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
    return new Date(`${day}T00:00:00+03:00`).toISOString();
};

/** Телфин отказал до набора: в звонках следа нет, поэтому пишем его в журнал событий. */
export async function recordRefusedCall(extension: string | null, reason: string): Promise<void> {
    await supabase.from('ui_events').insert({
        occurred_at: new Date().toISOString(),
        event: REFUSED_EVENT,
        target: `ext:${extension ?? '—'}`,
        details: { reason: reason.slice(0, 500) },
    }).then(({ error }: { error: { message: string } | null }) => {
        if (error) console.warn('[own-phone] отказ не записан:', error.message);
    });
    if (extension) await checkOwnPhone(extension);
}

/** Три неудачи подряд — предупреждаем владельца один раз; дозвонился — снимаем. */
export async function checkOwnPhone(extension: string, now: Date = new Date()): Promise<void> {
    const since = dayStartIso(now);
    const [{ data: calls }, { data: refused }, { data: alert }] = await Promise.all([
        supabase.from('raw_telphin_calls')
            .select('started_at, raw_payload')
            .eq('manager_extension', extension)
            .eq('direction', 'outgoing')
            .gte('started_at', since)
            .order('started_at', { ascending: false })
            .limit(OWN_PHONE_ALERT_STREAK),
        supabase.from('ui_events')
            .select('occurred_at')
            .eq('event', REFUSED_EVENT)
            .eq('target', `ext:${extension}`)
            .gte('occurred_at', since)
            .order('occurred_at', { ascending: false })
            .limit(OWN_PHONE_ALERT_STREAK),
        supabase.from('system_alerts').select('active').eq('key', OWN_PHONE_ALERT_PREFIX + extension).maybeSingle(),
    ]);

    const attempts = [
        ...((calls ?? []) as any[]).map((c) => ({ at: Date.parse(c.started_at), failed: ownPhoneFailure(c.raw_payload) !== null })),
        ...((refused ?? []) as any[]).map((r) => ({ at: Date.parse(r.occurred_at), failed: true })),
    ].sort((a, b) => b.at - a.at);
    if (!attempts.length) return;

    const active = Boolean((alert as any)?.active);
    const streak = failureStreak(attempts);
    if (streak === 0 && active) {
        await supabase.from('system_alerts')
            .update({ active: false, updated_at: now.toISOString() })
            .eq('key', OWN_PHONE_ALERT_PREFIX + extension);
        return;
    }
    if (streak < OWN_PHONE_ALERT_STREAK || active) return;

    const { data: manager } = await supabase.from('managers')
        .select('first_name, last_name').eq('telphin_extension', extension).eq('active', true).limit(1).maybeSingle();
    const who = [(manager as any)?.last_name, (manager as any)?.first_name].filter(Boolean).join(' ') || 'менеджер';
    const message = `${who}, добавочный ${extension}: телефон не принял ${OWN_PHONE_ALERT_STREAK} звонка подряд — клиентам не звонили. Проверьте Linphone на рабочем месте.`;

    // Строка раньше сообщения: иначе сбой записи слал бы предупреждение каждые две минуты.
    const { error } = await supabase.from('system_alerts').upsert(
        { key: OWN_PHONE_ALERT_PREFIX + extension, active: true, severity: 'warning', message, updated_at: now.toISOString() },
        { onConflict: 'key' },
    );
    if (error) throw new Error(`предупреждение о телефоне не записано: ${error.message}`);
    const chat = await ownerTelegramChatId();
    if (chat) await sendTelegramMessage(chat, `📵 ${message}`);
}

/** После подкачки звонков: проверяем только добавочные, которые звонили обратным вызовом. */
export async function watchOwnPhones(calls: Array<{ manager_extension?: string | null; raw_payload?: any }>): Promise<void> {
    const extensions = new Set(
        calls.filter((c) => c.manager_extension && c.raw_payload?.callback).map((c) => String(c.manager_extension).trim()),
    );
    for (const extension of Array.from(extensions)) await checkOwnPhone(extension);
}

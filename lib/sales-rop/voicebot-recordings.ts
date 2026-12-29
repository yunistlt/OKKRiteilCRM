/**
 * Записи звонков Василисы.
 *
 * Номера звонка Телфина в её журнале нет — есть телефон, «взяла в работу» и
 * «закончила». Звонит она по одному, поэтому её звонок — исходящий на этот
 * номер между этими двумя отметками.
 */
import { supabase } from '@/utils/supabase';
import { phoneTail } from '@/lib/orders-filter';

export type BotCallWindow = { phone: string; claimedAt: string; endedAt: string | null };
export type RawOutgoing = { to: string; startedAt: string; recordingUrl: string | null };

/** Телфин пишет время с точностью до секунды, часы серверов чуть расходятся. */
const SLACK_MS = 5_000;
/** Итога ещё нет — звонок идёт; дольше Василиса не разговаривает. */
const OPEN_MS = 10 * 60_000;

export function pickBotRecording(call: BotCallWindow, raws: RawOutgoing[]): string | null {
    const tail = phoneTail(call.phone);
    const from = Date.parse(call.claimedAt);
    if (!tail || !Number.isFinite(from)) return null;
    const to = call.endedAt ? Date.parse(call.endedAt) + SLACK_MS : from + OPEN_MS;
    const hit = raws
        .filter((r) => r.recordingUrl && phoneTail(r.to) === tail)
        .map((r) => ({ url: r.recordingUrl, at: Date.parse(r.startedAt) }))
        .filter((r) => r.at >= from - SLACK_MS && r.at <= to)
        .sort((a, b) => a.at - b.at)[0];
    return hit?.url ?? null;
}

/** Исходящие с записью на номера, которым Василиса звонила, — одним запросом. */
export async function loadBotOutgoing(calls: BotCallWindow[]): Promise<RawOutgoing[]> {
    const tails = Array.from(new Set(calls.map((c) => phoneTail(c.phone)).filter(Boolean)));
    const starts = calls.map((c) => Date.parse(c.claimedAt)).filter(Number.isFinite);
    if (!tails.length || !starts.length) return [];
    const { data, error } = await supabase
        .from('raw_telphin_calls')
        .select('to_number, started_at, recording_url')
        .eq('direction', 'outgoing')
        .gte('started_at', new Date(Math.min(...starts) - SLACK_MS).toISOString())
        .in('to_number_normalized', tails)
        .not('recording_url', 'is', null);
    if (error) console.error('[записи Василисы] не прочитались:', error.message);
    return ((data ?? []) as any[]).map((r) => ({ to: String(r.to_number ?? ''), startedAt: String(r.started_at), recordingUrl: r.recording_url }));
}

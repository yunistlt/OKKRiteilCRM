/**
 * Запись разговора по номеру звонка Телфина.
 *
 * ЗАКОН владельца 24.12.2026: где упомянут звонок, там его можно послушать.
 * Экран, который знает номер звонка, берёт ссылку здесь, а рисует её
 * `components/calls/CallRecordingButton` — второго плеера не заводим.
 */
import { supabase } from '@/utils/supabase';

/** Телфин отдаёт один и тот же звонок в разном регистре — ключ всегда прописными. */
export const callKey = (id: unknown): string => String(id ?? '').trim().toUpperCase();

/** Ссылки на записи: ключ — `callKey(номер звонка)`. Записи нет — ключа нет. */
export async function recordingsByCallId(ids: unknown[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const keys = Array.from(new Set(ids.map(callKey).filter(Boolean)));
    for (let i = 0; i < keys.length; i += 100) {
        const part = keys.slice(i, i + 100);
        const { data, error } = await supabase
            .from('raw_telphin_calls')
            .select('telphin_call_id, recording_url')
            .in('telphin_call_id', [...part, ...part.map((k) => k.toLowerCase())])
            .not('recording_url', 'is', null);
        // Запись — дополнение к экрану: не прочиталась — экран всё равно открывается.
        if (error) console.error('[записи разговоров] не прочитались:', error.message);
        for (const row of (data ?? []) as any[]) out.set(callKey(row.telphin_call_id), String(row.recording_url));
    }
    return out;
}

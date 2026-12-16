import { supabase } from '@/utils/supabase';
import { fetchTelphin, getTelphinToken } from '@/lib/telphin';
import { safeEnqueueCallTranscriptionJob, safeEnqueueSystemJob } from '@/lib/system-jobs';
import { telphinCallToRaw } from '@/lib/sync/telphin-map';
import { resolveTranscriptionStatus } from '@/lib/telphin-call-outcome';
import { processCallsForMissed } from '@/lib/sales-rop/missed-calls';
import { watchOwnPhones } from '@/lib/calls/own-phone';

// Helper to format date for Telphin: YYYY-MM-DD HH:mm:ss
function formatTelphinDate(date: Date) {
    const pad = (n: number) => String(n).padStart(2, '0');
    return (
        date.getUTCFullYear() + '-' +
        pad(date.getUTCMonth() + 1) + '-' +
        pad(date.getUTCDate()) + ' ' +
        pad(date.getUTCHours()) + ':' +
        pad(date.getUTCMinutes()) + ':' +
        pad(date.getUTCSeconds())
    );
}

export interface SyncResult {
    success: boolean;
    total_synced?: number;
    new_cursor?: string;
    mode?: string;
    rule_engine_violations?: any;
    error?: string;
}

interface TelphinSyncOptions {
    storageKey: string;
    errorKey: string;
    lagKey?: string;
    source: string;
    defaultLookbackMinutes: number;
    fetchCount: number;
    forceResync?: boolean;
    hours?: number;
    modePrefix: string;
    unboundedCursor?: boolean;
    slidingWindow?: boolean;
}

function getDefaultTelphinFallbackMinutes() {
    const parsed = Number.parseInt(process.env.TELPHIN_FALLBACK_MINUTES || '15', 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return 15;
    }
    return parsed;
}

async function recordTelphinFallbackSuccess(cursor: string) {
    const now = new Date().toISOString();
    const lagSeconds = Math.max(0, Math.floor((Date.now() - new Date(cursor).getTime()) / 1000));

    const { error } = await supabase.from('sync_state').upsert([
        {
            key: 'telphin_last_sync_time',
            value: cursor,
            updated_at: now,
        },
        {
            key: 'telphin_fallback_lag_seconds',
            value: String(lagSeconds),
            updated_at: now,
        },
        {
            key: 'telphin_fallback_last_error',
            value: '',
            updated_at: now,
        },
    ], { onConflict: 'key' });

    if (error) throw error;
}

async function recordTelphinFallbackFailure(message: string) {
    const now = new Date().toISOString();
    const { error } = await supabase.from('sync_state').upsert({
        key: 'telphin_fallback_last_error',
        value: message.slice(0, 1500),
        updated_at: now,
    }, { onConflict: 'key' });

    if (error) throw error;
}

async function recordTelphinSyncSuccess(cursor: string, options: TelphinSyncOptions) {
    if (options.storageKey === 'telphin_last_sync_time') {
        await recordTelphinFallbackSuccess(cursor);
        return;
    }

    const now = new Date().toISOString();
    const entries = [
        {
            key: options.storageKey,
            value: cursor,
            updated_at: now,
        },
        {
            key: options.errorKey,
            value: '',
            updated_at: now,
        },
    ];

    if (options.lagKey) {
        const lagSeconds = Math.max(0, Math.floor((Date.now() - new Date(cursor).getTime()) / 1000));
        entries.push({
            key: options.lagKey,
            value: String(lagSeconds),
            updated_at: now,
        });
    }

    const { error } = await supabase.from('sync_state').upsert(entries, { onConflict: 'key' });
    if (error) throw error;
}

async function recordTelphinSyncFailure(message: string, options: TelphinSyncOptions) {
    if (options.errorKey === 'telphin_fallback_last_error') {
        await recordTelphinFallbackFailure(message);
        return;
    }

    const now = new Date().toISOString();
    const { error } = await supabase.from('sync_state').upsert({
        key: options.errorKey,
        value: message.slice(0, 1500),
        updated_at: now,
    }, { onConflict: 'key' });

    if (error) throw error;
}

function getTelphinBacklogRecoveryHours() {
    const parsed = Number.parseInt(process.env.TELPHIN_BACKLOG_RECOVERY_HOURS || '24', 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return 24;
    }
    return parsed;
}

async function runTelphinCallHistorySync(options: TelphinSyncOptions): Promise<SyncResult> {
    const TELPHIN_APP_KEY = process.env.TELPHIN_APP_KEY || process.env.TELPHIN_CLIENT_ID;
    const TELPHIN_APP_SECRET = process.env.TELPHIN_APP_SECRET || process.env.TELPHIN_CLIENT_SECRET;

    if (!TELPHIN_APP_KEY || !TELPHIN_APP_SECRET) {
        await recordTelphinSyncFailure('Telphin config missing: TELPHIN_APP_KEY or TELPHIN_APP_SECRET not set', options);
        return { success: false, error: 'Telphin config missing' };
    }

    try {
        const token = await getTelphinToken();
        const now = new Date();
        const maxLookbackMs = options.defaultLookbackMinutes * 60 * 1000;

        let start = new Date(Date.now() - maxLookbackMs);

        if (options.forceResync) {
            const forceHours = options.hours || Math.max(1, Math.ceil(options.defaultLookbackMinutes / 60));
            console.log(`[TelphinSync:${options.source}] Forced resync requested. Looking back ${forceHours} hours.`);
            start = new Date(Date.now() - forceHours * 60 * 60 * 1000);
        } else if (options.slidingWindow) {
            // Sliding reconciliation window: always re-scan a trailing window so calls that appear in
            // Telphin's call_history late (or were skipped by a forward-only cursor) are still captured.
            // Upserts are idempotent (onConflict telphin_call_id), so re-fetching the window is safe.
            console.log(`[TelphinSync:${options.source}] Sliding window sync from`, start.toISOString());
        } else {
            const { data: state } = await supabase
                .from('sync_state')
                .select('value')
                .eq('key', options.storageKey)
                .single();

            if (state?.value) {
                const storedDate = new Date(state.value);
                if (storedDate < now) {
                    // Re-scan a small overlap behind the cursor to catch calls that became queryable in
                    // Telphin's history slightly after their slot was first synced.
                    const overlapMs = 5 * 60 * 1000;
                    // For backfill/recovery: always honour the stored cursor even if it's older than maxLookbackMs.
                    // For regular fallback: bound to maxLookbackMs so we don't accidentally query months of data.
                    const useUnboundedCursor = storedDate.getTime() < now.getTime() - maxLookbackMs;
                    const boundedStart = useUnboundedCursor && options.unboundedCursor
                        ? storedDate
                        : new Date(Math.max(storedDate.getTime() - overlapMs, now.getTime() - maxLookbackMs));
                    start = boundedStart;
                    console.log(`[TelphinSync:${options.source}] Incremental sync from state:`, start.toISOString());
                } else {
                    console.warn(`[TelphinSync:${options.source}] Stored cursor is in the future, falling back to default window.`, state.value);
                }
            }
        }

        const userRes = await fetchTelphin('https://apiproxy.telphin.ru/api/ver1.0/user', {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!userRes.ok) {
            const text = await userRes.text();
            throw new Error(`Telphin user lookup failed: ${userRes.status} ${text.substring(0, 200)}`);
        }
        const userData = await userRes.json();
        const clientId = userData.client_id;
        if (!clientId) throw new Error('Could not resolve Telphin Client ID');

        // Drain the whole window in a single run by paginating forward. A single fetch capped at
        // `fetchCount` used to silently leave the rest of a busy window for "next time", and the
        // forward-only cursor meant skipped/late calls were never re-fetched. Re-fetching is safe:
        // the upsert is idempotent on telphin_call_id.
        const PAGE_SAFETY_LIMIT = 200;              // hard cap on pages per run (backstop vs runaway loop)
        const RUN_DEADLINE = Date.now() + 250_000;  // wall-clock budget (route maxDuration is 300s)

        const processBatch = async (calls: any[]): Promise<number> => {
            const rawCalls = calls.map((r: any) => telphinCallToRaw(r));

            const { error: rawError } = await supabase.from('raw_telphin_calls')
                .upsert(rawCalls, { onConflict: 'telphin_call_id' });

            if (rawError) {
                console.error(`[TelphinSync:${options.source}] Upsert Error:`, rawError);
                throw rawError;
            }

            /**
             * Честный статус расшифровки — сразу при записи звонка.
             *
             * У колонки статуса значение по умолчанию `pending`, а этот синк —
             * главный путь попадания звонков в базу — правило «расшифровать
             * нечего» не применял. Поэтому недозвоны и короткие соединения
             * копились в очереди: на 25.10.2026 там висело 910 звонков, и ни у
             * одного не было записи. Разбор очереди каждый раз перебирал их
             * заново, а счётчик «ждут расшифровки» ничего не значил.
             *
             * Трогаем только те строки, где работа ещё не начиналась
             * (`pending`, пусто) — у расшифрованных статус не перезаписываем.
             */
            const byStatus = new Map<string, string[]>();
            for (const rawCall of rawCalls) {
                const honest = resolveTranscriptionStatus({
                    rawPayload: rawCall.raw_payload,
                    recordingUrl: rawCall.recording_url,
                    currentStatus: null,
                });
                if (!honest) continue;
                const list = byStatus.get(honest) ?? [];
                list.push(rawCall.telphin_call_id);
                byStatus.set(honest, list);
            }

            for (const [status, ids] of Array.from(byStatus.entries())) {
                const { error: statusError } = await supabase
                    .from('raw_telphin_calls')
                    .update({ transcription_status: status })
                    .in('telphin_call_id', ids)
                    .is('transcript', null)
                    .or('transcription_status.is.null,transcription_status.eq.pending');
                if (statusError) {
                    console.warn(`[TelphinSync:${options.source}] статус «${status}» не проставился:`, statusError.message);
                }
            }

            for (const rawCall of rawCalls) {
                await safeEnqueueSystemJob({
                    jobType: 'call_match',
                    payload: {
                        telphin_call_id: rawCall.telphin_call_id,
                        source: options.source,
                        started_at: rawCall.started_at,
                    },
                    priority: 30,
                    idempotencyKey: `call_match:${rawCall.telphin_call_id}:${options.source}`,
                });

                if (rawCall.recording_url) {
                    await safeEnqueueCallTranscriptionJob({
                        callId: rawCall.telphin_call_id,
                        source: options.source,
                        recordingUrl: rawCall.recording_url,
                        startedAt: rawCall.started_at,
                        payload: {
                            recording_ready_at: new Date().toISOString(),
                        },
                    });
                }
            }

            // После того как все звонки сохранены в raw_telphin_calls, проверяем, нет ли среди них наших колбэков
            await processCallbackMatches(rawCalls.map((c: any) => c.telphin_call_id));

            /**
             * Неотвеченный входящий → задача «перезвонить» первой в плане дня, а
             * разговор с номером закрывает её сам (ТЗ владельца 13.12.2026).
             * Сбой здесь подкачку не роняет: звонки важнее, задачи догонят
             * следующим проходом.
             */
            try {
                await processCallsForMissed(rawCalls as any);
            } catch (e: any) {
                console.warn(`[TelphinSync:${options.source}] пропущенные звонки не разобраны:`, e?.message);
            }

            // Телефон менеджера три раза подряд не принял звонок — говорим владельцу.
            try {
                await watchOwnPhones(rawCalls);
            } catch (e: any) {
                console.warn(`[TelphinSync:${options.source}] телефоны менеджеров не проверены:`, e?.message);
            }

            return rawCalls.length;
        };

        let totalSynced = 0;
        let windowStart = start;
        let nextCursor = start.toISOString();
        let pages = 0;
        let exhausted = false;

        while (pages < PAGE_SAFETY_LIMIT && Date.now() < RUN_DEADLINE) {
            pages++;

            const params = new URLSearchParams({
                start_datetime: formatTelphinDate(windowStart),
                end_datetime: formatTelphinDate(now),
                order: 'asc',
                count: String(options.fetchCount)
            });

            const url = `https://apiproxy.telphin.ru/api/ver1.0/client/${clientId}/call_history/?${params.toString()}`;
            console.log(`[TelphinSync:${options.source}] Fetching page ${pages}: ${url}`);

            const res = await fetchTelphin(url, {
                headers: { 'Authorization': `Bearer ${token}` }
            });

            if (!res.ok) {
                const text = await res.text();
                throw new Error(`Telphin API Error ${res.status}: ${text.substring(0, 200) || res.statusText}`);
            }

            const data = await res.json();
            const calls = data.call_history || (Array.isArray(data) ? data : []);
            console.log(`[TelphinSync:${options.source}] Page ${pages}: fetched ${calls.length} calls.`);

            if (calls.length === 0) {
                if (pages === 1) nextCursor = now.toISOString();
                exhausted = true;
                break;
            }

            totalSynced += await processBatch(calls);

            const lastCall = calls[calls.length - 1];
            const lastTimeRaw = lastCall.start_time_gmt || lastCall.init_time_gmt || lastCall.bridged_time_gmt;
            const lastDate = new Date(lastTimeRaw + (lastTimeRaw.includes('Z') ? '' : 'Z'));
            nextCursor = lastDate.toISOString();

            // Caught up: a short page means the window is drained.
            if (calls.length < options.fetchCount) {
                exhausted = true;
                break;
            }

            // Advance the window. Guarantee forward progress even if the whole page shares the
            // boundary second (otherwise we'd re-fetch the same page forever).
            let advanced = lastDate;
            if (advanced.getTime() <= windowStart.getTime()) {
                advanced = new Date(windowStart.getTime() + 1000);
            }
            windowStart = advanced;

            // Persist intermediate progress for resumable (forward-cursor) modes so a mid-run timeout
            // doesn't lose ground. Sliding-window mode ignores the cursor for its start, so skip it there.
            if (!options.slidingWindow) {
                await recordTelphinSyncSuccess(nextCursor, options);
            }
        }

        await recordTelphinSyncSuccess(nextCursor, options);

        return {
            success: true,
            total_synced: totalSynced,
            new_cursor: nextCursor,
            mode: exhausted
                ? `${options.modePrefix}_caught_up`
                : `${options.modePrefix}_partial`
        };

    } catch (error: any) {
        console.error(`Telphin Sync Logic Error (${options.source}):`, error);
        await recordTelphinSyncFailure(error.message || `Unknown ${options.source} error`, options);
        return { success: false, error: error.message };
    }
}

export async function runTelphinSync(forceResync: boolean = false, hours: number = 2): Promise<SyncResult> {
    return runTelphinCallHistorySync({
        storageKey: 'telphin_last_sync_time',
        errorKey: 'telphin_fallback_last_error',
        lagKey: 'telphin_fallback_lag_seconds',
        source: 'telphin_fallback_sync',
        defaultLookbackMinutes: getDefaultTelphinFallbackMinutes(),
        fetchCount: 50,
        forceResync,
        hours,
        modePrefix: forceResync ? 'forced_resync' : 'fallback',
    });
}

export async function runTelphinBacklogRecovery(forceResync: boolean = false, hours: number = getTelphinBacklogRecoveryHours()): Promise<SyncResult> {
    return runTelphinCallHistorySync({
        storageKey: 'telphin_backfill_cursor',
        errorKey: 'telphin_backfill_last_error',
        source: 'telphin_backlog_recovery',
        defaultLookbackMinutes: hours * 60,
        fetchCount: 100,
        forceResync,
        hours,
        modePrefix: forceResync ? 'backfill_forced_resync' : 'backfill',
        unboundedCursor: true,
        // Re-scan the trailing window every run so late-arriving / previously-skipped calls are
        // captured (forward-only cursor used to walk past them and never return). Idempotent upsert.
        slidingWindow: true,
    });
}

async function processCallbackMatches(syncedCallIds: string[]) {
    if (syncedCallIds.length === 0) return;

    // 1. Находим запросы на звонок, которые сейчас в статусе 'calling' и имеют один из синхронизированных ID
    const { data: requests, error: fetchError } = await supabase
        .from('widget_callback_requests')
        .select('*')
        .in('telphin_call_id', syncedCallIds)
        .eq('status', 'calling');

    if (fetchError || !requests || requests.length === 0) return;

    for (const request of requests) {
        // 2. Получаем детали звонка из уже сохраненных сырых данных
        const { data: callData } = await supabase
            .from('raw_telphin_calls')
            .select('*')
            .eq('telphin_call_id', request.telphin_call_id)
            .single();

        if (!callData) continue;

        // 3. Определяем успех звонка
        // В Телфине, если duration_sec > 0, значит разговор состоялся (bridged)
        const isSuccess = (callData.duration_sec || 0) > 0;
        const newStatus = isSuccess ? 'completed' : 'failed';

        // 4. Обновляем статус запроса
        await supabase
            .from('widget_callback_requests')
            .update({ status: newStatus })
            .eq('id', request.id);

        // 5. Артем пишет финальное сообщение в чат
        const finalMessage = isSuccess 
            ? '✅ Звонок завершен. Рад, что удалось пообщаться! Если возникнут вопросы — я всегда на связи в этом чате.'
            : '⚠️ К сожалению, не удалось установить соединение (не ответили или занято). Менеджеры попробуют перезвонить вам вручную чуть позже.';

        await supabase.from('widget_messages').insert({
            session_id: request.session_id,
            role: 'system',
            content: finalMessage
        });
        
        console.log(`[Artem:Callback] Match found for ${request.telphin_call_id}. Result: ${newStatus}`);
    }
}

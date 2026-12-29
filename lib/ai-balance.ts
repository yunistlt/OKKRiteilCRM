/**
 * Остаток денег на счёте OpenAI и проверка «живости» ключа.
 *
 * OpenAI НЕ отдаёт остаток счёта по обычному secret-ключу (эндпоинты /v1/dashboard/billing/*
 * требуют session key из браузера), поэтому остаток считаем сами:
 *   остаток = последний снимок баланса (ai_balance_snapshots) − наши расходы (ai_usage_events) после него.
 * Снимок заносится при каждом пополнении. Порог алерта и курс USD→EUR — в ai_cost_settings.
 *
 * Независимо от расчёта делаем дешёвый ping к API: он ловит реальное «деньги кончились»
 * (429 insufficient_quota) даже если снимок устарел.
 */
import { supabase } from '@/utils/supabase';
import { getOpenAIBaseUrl, getOpenAIGateHeaders } from '@/utils/openai';
import { MODELS } from '@/lib/ai/models';

export interface AiBalanceSettings {
    usdToEur: number;
    alertEur: number;
    muteHours: number;
}

export interface AiBalanceState {
    /** Остаток в USD; null — снимка баланса ещё нет, посчитать не от чего. */
    balanceUsd: number | null;
    balanceEur: number | null;
    spentSinceSnapshotUsd: number;
    snapshotAt: string | null;
    /** true — расход перекрыл снимок: было пополнение, которое не занесли. */
    snapshotStale: boolean;
    /** Средний расход в USD за сутки по последним 7 дням (для прогноза «хватит на N дней»). */
    burnPerDayUsd: number;
    daysLeft: number | null;
}

export async function getAiBalanceSettings(): Promise<AiBalanceSettings> {
    const { data } = await supabase
        .from('ai_cost_settings')
        .select('usd_to_eur, balance_alert_eur, balance_alert_mute_hours')
        .maybeSingle();
    return {
        usdToEur: Number(data?.usd_to_eur) || 0.92,
        alertEur: Number(data?.balance_alert_eur) || 3,
        muteHours: Number(data?.balance_alert_mute_hours) || 6,
    };
}

/** Сумма расходов с указанного момента; считает БД, а не приложение. */
async function sumUsageUsd(sinceIso: string): Promise<number> {
    const { data, error } = await supabase.rpc('ai_usage_summary', { since: sinceIso });
    if (error) throw new Error(`Не удалось посчитать расход с ${sinceIso}: ${error.message}`);
    const row = Array.isArray(data) ? data[0] : data;
    return Number(row?.usd) || 0;
}

/** Считает остаток от последнего снимка баланса за вычетом расходов после него. */
export async function getAiBalanceState(settings: AiBalanceSettings): Promise<AiBalanceState> {
    const { data: snap } = await supabase
        .from('ai_balance_snapshots')
        .select('balance_usd, occurred_at')
        .order('occurred_at', { ascending: false })
        .limit(1)
        .maybeSingle();

    const sinceIso = snap?.occurred_at || null;
    // Суммы считает БД: REST-клиент отдаёт максимум 1000 строк, а вызовов тысячи,
    // и расход после снимка молча занижался бы.
    const spent = sinceIso ? await sumUsageUsd(sinceIso) : 0;

    const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    const burnPerDayUsd = (await sumUsageUsd(weekAgo)) / 7;

    // Расход перекрыл снимок — значит после него было пополнение, которое никто не занёс.
    // Считать остаток не от чего: лучше честное «не знаю», чем ноль, на который
    // сторож будет каждые несколько часов слать ложное «деньги заканчиваются».
    const snapshotStale = !!snap && spent >= Number(snap.balance_usd);
    const balanceUsd = snap && !snapshotStale ? Number(snap.balance_usd) - spent : null;

    return {
        balanceUsd,
        balanceEur: balanceUsd === null ? null : balanceUsd * settings.usdToEur,
        spentSinceSnapshotUsd: spent,
        snapshotAt: sinceIso,
        snapshotStale,
        burnPerDayUsd,
        daysLeft: balanceUsd !== null && burnPerDayUsd > 0 ? balanceUsd / burnPerDayUsd : null,
    };
}

/** Дешёвый вызов к OpenAI: ловит реальное «деньги кончились» и мёртвый ключ. */
export async function pingOpenAi(): Promise<{ ok: boolean; quotaExhausted: boolean; status: number; message?: string }> {
    const key = process.env.OPENAI_API_KEY;
    if (!key) return { ok: false, quotaExhausted: false, status: 0, message: 'OPENAI_API_KEY не задан' };
    try {
        // Проверка живости обязана идти ТЕМ ЖЕ путём, что и рабочие вызовы: если они ходят через
        // шлюз, а пинг — напрямую, он покажет «OpenAI доступен» ровно там, где всё лежит.
        const base = (getOpenAIBaseUrl() || 'https://api.openai.com/v1').replace(/\/+$/, '');
        const res = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${key}`,
                'Content-Type': 'application/json',
                ...(getOpenAIGateHeaders() || {}),
            },
            body: JSON.stringify({
                model: MODELS.fast,
                messages: [{ role: 'user', content: 'ping' }],
                max_completion_tokens: 16,
                reasoning_effort: 'none',
            }),
        });
        if (res.ok) return { ok: true, quotaExhausted: false, status: res.status };
        const body = await res.text();
        const quotaExhausted = res.status === 429
            && (body.includes('insufficient_quota') || body.includes('credit_balance_exhausted'));
        return { ok: false, quotaExhausted, status: res.status, message: body.slice(0, 300) };
    } catch (e: any) {
        return { ok: false, quotaExhausted: false, status: 0, message: e?.message };
    }
}

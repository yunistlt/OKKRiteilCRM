import { isCronHeaderAuthorized } from '@/lib/cron-auth';
import { NextRequest, NextResponse } from 'next/server';
import { recordWorkerFailure, recordWorkerSuccess } from '@/lib/system-worker-state';
import { sendNotification } from '@/lib/notify/send';
import { catalogPing, marketingConfigured } from '@/lib/shtab/lvz';
import { nextCatalogState, type CatalogState } from '@/lib/shtab/catalog-watchdog';
import { supabase } from '@/utils/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const WORKER_KEY = 'system_jobs.catalog_watchdog';
const STATE_KEY = 'catalog_watchdog_state';

/**
 * Сторож каталога сайта.
 *
 * 23.12.2026 база каталога зависла и лежала около 20 часов: менеджеры не могли
 * добавить товар в заказ, а владелец узнал об этом от них наутро.
 * Нагрузка: раз в 5 минут один запрос на одну строку.
 */
export async function GET(req: NextRequest) {
    if (!isCronHeaderAuthorized(req)) {
        return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    try {
        if (!marketingConfigured()) return NextResponse.json({ ok: true, status: 'disabled' });

        const { data, error } = await supabase.from('sync_state').select('value').eq('key', STATE_KEY).maybeSingle();
        if (error) throw new Error(error.message);
        const before = (data?.value ?? '') as CatalogState;

        const ping = await catalogPing();
        const { state, action } = nextCatalogState(before, ping.ok);

        if (action === 'alert') {
            // Причина приходит снаружи, а сообщение уходит разметкой HTML.
            const reason = String(ping.reason ?? 'нет ответа').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            await sendNotification(
                'system.catalog_watchdog',
                '⚠️ Каталог сайта не отвечает: менеджеры не могут добавить товар в заказ.\n'
                    + `Причина: ${reason}\n`
                    + 'Что сделать: Supabase → проект Calc_bot → Settings → General → Restart project.',
            );
        } else if (action === 'recovered') {
            await sendNotification('system.catalog_watchdog', '✅ Каталог сайта снова работает, товары в заказ добавляются.');
        }

        if (state !== before) {
            const saved = await supabase.from('sync_state').upsert(
                { key: STATE_KEY, value: state, updated_at: new Date().toISOString() },
                { onConflict: 'key' },
            );
            if (saved.error) throw new Error(saved.error.message);
        }

        await recordWorkerSuccess(WORKER_KEY, { ok: ping.ok, reason: ping.reason ?? null, action });
        return NextResponse.json({ ok: true, catalog: ping.ok, action });
    } catch (error: any) {
        await recordWorkerFailure(WORKER_KEY, error?.message || 'Сбой сторожа каталога');
        return NextResponse.json({ ok: false, error: error?.message }, { status: 500 });
    }
}

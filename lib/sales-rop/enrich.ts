import { supabase } from '@/utils/supabase';
import { companyByInn, isDadataConfigured } from '@/lib/sales-rop/dadata';
import { revenueByInn } from '@/lib/sales-rop/fns-revenue';

/**
 * Кто эти клиенты на самом деле.
 *
 * В базе клиент — это название и ИНН. Кто он: завод, стройка или перекупщик,
 * одна площадка или двадцать филиалов, жив ли вообще — из наших данных не
 * видно. А это и есть разница между «позвонить обязательно» и «можно потом».
 *
 * Спрашиваем Dadata по ИНН. Бесплатный тариф даёт отрасль, регион, филиалы и
 * статус; выручку и штат не даёт — на них ничего не строим.
 *
 * Ходим маленькими пачками: 5 084 клиента разом не нужны никому, а дневной
 * лимит подсказок один на всю компанию, и делить его с другими задачами надо
 * бережно.
 */

export type EnrichResult = { checked: number; updated: number; dead: number; skipped: boolean };

/** Клиент, которого давно не проверяли: реквизиты компаний меняются. */
const RECHECK_DAYS = 180;

export async function enrichClients(limit = 200): Promise<EnrichResult> {
    if (!isDadataConfigured()) return { checked: 0, updated: 0, dead: 0, skipped: true };

    const stale = new Date(Date.now() - RECHECK_DAYS * 24 * 3600_000).toISOString();
    const { data, error } = await supabase
        .from('sales_client_relation')
        .select('client_key, inn, enriched_at')
        .not('inn', 'is', null)
        .or(`enriched_at.is.null,enriched_at.lt.${stale}`)
        // Сначала те, кто дороже: если лимит кончится, он кончится на мелких.
        .order('total_summ', { ascending: false })
        .limit(limit);
    if (error || !data?.length) return { checked: 0, updated: 0, dead: 0, skipped: false };

    let updated = 0;
    let dead = 0;

    for (const row of data as any[]) {
        const inn = String(row.inn).trim();
        if (!/^\d{10}(\d{2})?$/.test(inn)) {
            // Мусор в поле ИНН: помечаем проверенным, чтобы не спрашивать вечно.
            await supabase
                .from('sales_client_relation')
                .update({ enriched_at: new Date().toISOString() })
                .eq('client_key', row.client_key);
            continue;
        }

        const info = await companyByInn(inn).catch(() => null);
        if (!info) {
            await supabase
                .from('sales_client_relation')
                .update({ enriched_at: new Date().toISOString() })
                .eq('client_key', row.client_key);
            continue;
        }

        if (!info.alive) dead += 1;
        const { error: upErr } = await supabase
            .from('sales_client_relation')
            .update({
                okved_code: info.activityCode,
                activity: info.activity,
                region: info.region,
                branches: info.branches,
                company_alive: info.alive,
                company_status: info.status,
                // Штат приезжает только на тарифе, который его отдаёт.
                employees: info.employees,
                // Выручку пишем, только если Dadata её отдала: на бесплатном
                // тарифе пусто, а настоящая цифра приходит из ФНС
                // (`enrichRevenue`) — затирать её пустотой нельзя.
                ...(info.revenue !== null ? { revenue: info.revenue, revenue_year: info.revenueYear } : {}),
                enriched_at: new Date().toISOString(),
            })
            .eq('client_key', row.client_key);
        if (!upErr) updated += 1;
    }

    return { checked: data.length, updated, dead, skipped: false };
}

export type RevenueResult = { checked: number; found: number; failed: boolean };

/**
 * Выручка из ФНС для тех, кому считали, но кто не купил.
 *
 * Правило «Развития клиентов» (владелец, 11.12.2026): «считали» с ИНН берём в
 * блок, только если выручка компании не ниже порога из настроек. Поэтому
 * спрашиваем ФНС только про них: покупавшие идут в блок и так, а про тех, кто
 * лишь обращался, выручка не нужна.
 *
 * Пачками и с паузой: ресурс государственный, долбить его незачем. Если он не
 * отвечает — останавливаемся до следующего прогона, клиента не помечаем.
 */
export async function enrichRevenue(limit = 100): Promise<RevenueResult> {
    const stale = new Date(Date.now() - RECHECK_DAYS * 24 * 3600_000).toISOString();
    const { data, error } = await supabase
        .from('sales_client_relation')
        .select('client_key, inn')
        .eq('stage', 'schitali')
        .eq('muted', false)
        .not('manager_id', 'is', null)
        .not('inn', 'is', null)
        .or(`revenue_checked_at.is.null,revenue_checked_at.lt.${stale}`)
        // Сначала крупные просчёты: они первыми и попадут в план.
        .order('last_order_amount', { ascending: false })
        .limit(limit);
    if (error || !data?.length) return { checked: 0, found: 0, failed: false };

    let checked = 0;
    let found = 0;
    // ФНС отвечает с перебоями: часть подключений висит, следующее проходит.
    // Каждый ИНН спрашиваем до двух раз; три сбоя подряд — ресурс лежит,
    // останавливаемся до следующего прогона.
    let failsInRow = 0;
    for (const row of data as any[]) {
        const inn = String(row.inn).trim();
        const now = new Date().toISOString();
        // ИП (12 цифр) и мусор в поле отчётность не сдают — спрашивать незачем.
        if (!/^\d{10}$/.test(inn)) {
            await supabase.from('sales_client_relation').update({ revenue_checked_at: now }).eq('client_key', row.client_key);
            checked += 1;
            continue;
        }
        const fns = await revenueByInn(inn).catch(() => revenueByInn(inn)).catch(() => null);
        if (!fns) {
            failsInRow += 1;
            if (failsInRow >= 3) return { checked, found, failed: true };
            continue;
        }
        failsInRow = 0;
        await supabase
            .from('sales_client_relation')
            .update(
                fns.revenue !== null
                    ? { revenue: fns.revenue, revenue_year: fns.year, revenue_checked_at: now }
                    : { revenue_checked_at: now },
            )
            .eq('client_key', row.client_key);
        checked += 1;
        if (fns.revenue !== null) found += 1;
        await new Promise((r) => setTimeout(r, 300));
    }
    return { checked, found, failed: false };
}

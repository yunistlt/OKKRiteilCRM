/**
 * Анна отбирает клиентов для развития (решение владельца 14.12.2026).
 *
 * Цепочка: Анна → Роман → менеджер по развитию клиентов.
 *   1. Раз в сутки Анна берёт пул развития — покупали, молчат больше года,
 *      компания жива (SQL `sales_client_dev_pick`) — и ставит новых клиентов
 *      себе в очередь: снимок клиента кладётся в `sales_client_insight.dev_candidate`.
 *   2. Днём, небольшими порциями, разбирает очередь моделью: по досье клиента
 *      решает «подходит для развития или нет и почему» (`dev_fit`, `dev_reason`).
 *      Отдельно отмечает, кому звонить нельзя никому (`dev_stop`): просил не
 *      звонить, отказался работать, конфликт, рекламация.
 *      Инструкция — `ai_prompts.anna_client_dev_fit`.
 *   3. Утром Роман берёт только отмеченных и проверяет их по живым данным:
 *      нет текущего заказа, не было звонка или письма за 60 дней — и отдаёт
 *      менеджеру развития (`client-dev-plan.ts`, SQL `sales_client_dev_ready`).
 *
 * Зачем так: 14.12.2026 утренний план упал по таймауту базы — тяжёлый отбор
 * по всей базе клиентов шёл в 08:00 вместе со всем остальным. Теперь он идёт в
 * фоне, а Роман утром читает готовые отметки.
 *
 * Нагрузка: крон каждые 15 минут в рабочие часы (40 запусков в день). Отбор
 * пула — раз в сутки (один запрос ~1–6 с). Разбор — до `client_dev_anna_batch`
 * клиентов за запуск: по клиенту заказы группы, разбор последнего заказа,
 * вызов модели и одна запись.
 */
import { supabase } from '@/utils/supabase';
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { AiAgent, recordAiUsage } from '@/lib/ai-usage';
import { catalogCategories } from '@/lib/sales-rop/analyst';
import { buildInsightInput } from '@/lib/insight-input';
import { loadStatusNames } from '@/lib/own-crm/status-code';
import { formatIntRu } from '@/lib/format';
import type { ClientDevCandidate } from '@/lib/sales-rop/client-dev-plan';
import { MODELS } from '@/lib/ai/models';

/** Через сколько дней Анна заново смотрит уже разобранного клиента. */
const RECHECK_DAYS = 90;
/** Как часто заново берётся пул развития. */
const SCAN_EVERY_HOURS = 20;
/** Сколько секунд разбирать за один запуск: у крона 300 с, оставляем запас. */
const TIME_BUDGET_MS = 200_000;
/** Пул сейчас ~2,7 тыс. клиентов; потолок с запасом — чтобы увидеть, если он вырастет. */
const POOL_LIMIT = 10_000;
const SCANNED_AT_KEY = 'client_dev_anna_scanned_at';

/** Снимок клиента из пула. Дата последней покупки — датой, чтобы «дней назад» считалось на день выдачи. */
export type DevCandidateSnapshot = Omit<ClientDevCandidate, 'days_since'> & { last_purchase_on: string | null };

export type AnnaClientDevResult = {
    scanned: null | { pool: number; queued: number; refreshed: number; left: number };
    /** Отбор пула не удался в этот запуск (повторится в следующий). */
    scanError?: string;
    checked: number;
    fit: number;
    notFit: number;
    failed: number;
    queueLeft: number;
};

/** Сравнение снимков без учёта порядка полей: база хранит их в своём порядке. */
export function stable(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value as object).sort().map((k) => `${JSON.stringify(k)}:${stable((value as any)[k])}`).join(',')}}`;
    }
    return JSON.stringify(value ?? null);
}

export function snapshotOf(r: ClientDevCandidate, today: Date): DevCandidateSnapshot {
    const { days_since, ...rest } = r;
    const last = days_since === null || days_since === undefined
        ? null
        : new Date(today.getTime() - Number(days_since) * 86_400_000).toISOString().slice(0, 10);
    return { ...rest, last_purchase_on: last };
}

/**
 * По какому заказу звонить, решает утренняя подготовка списка
 * (`sales_client_dev_ready`: последняя покупка с нормальным номером). Обновление
 * снимка этот выбор не затирает — в пуле лежит последний тронутый заказ, а он
 * бывает отменённым.
 */
export function keepContactOrder(next: DevCandidateSnapshot, prev: DevCandidateSnapshot): DevCandidateSnapshot {
    return { ...next, last_order_id: prev.last_order_id, last_order_number: prev.last_order_number };
}

async function readSetting(key: string): Promise<string | null> {
    const { data } = await supabase.from('sales_rop_settings').select('value').eq('key', key).maybeSingle();
    return data?.value ?? null;
}

/** Все клиенты, уже стоявшие у Анны в развитии (постранично: их больше лимита ответа в 1000 строк). */
async function loadExisting(): Promise<Map<string, { candidate: DevCandidateSnapshot; checkedAt: string | null }>> {
    const out = new Map<string, { candidate: DevCandidateSnapshot; checkedAt: string | null }>();
    for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
            .from('sales_client_insight')
            .select('client_key, dev_candidate, dev_checked_at')
            .not('dev_candidate', 'is', null)
            .order('client_key')
            .range(from, from + 999);
        if (error) throw new Error(error.message);
        for (const row of (data ?? []) as any[]) {
            out.set(String(row.client_key), { candidate: row.dev_candidate, checkedAt: row.dev_checked_at });
        }
        if (!data || data.length < 1000) break;
    }
    return out;
}

/**
 * Шаг 1: пул развития → очередь Анны. Пишем только то, что изменилось: у базы
 * слабый диск, и переписывать тысячи одинаковых строк каждый день незачем.
 */
export async function scanClientDevPool(now = new Date()): Promise<NonNullable<AnnaClientDevResult['scanned']>> {
    // Весь пул одним значением: строк больше лимита REST (1000), а читать
    // страницами — значит трижды гонять тяжёлый отбор.
    const { data, error } = await supabase.rpc('sales_client_dev_pool_snapshot', { p_limit: POOL_LIMIT });
    if (error) throw new Error(`Пул развития не прочитался: ${error.message}`);
    const pool = (Array.isArray(data) ? data : []) as ClientDevCandidate[];
    const existing = await loadExisting();
    const recheckBefore = new Date(now.getTime() - RECHECK_DAYS * 86_400_000).toISOString();
    const nowIso = now.toISOString();

    const rows: any[] = [];
    let queued = 0;
    let refreshed = 0;
    const inPool = new Set<string>();
    for (const r of pool) {
        const key = String(r.client_key);
        inPool.add(key);
        const snapshot = snapshotOf(r, now);
        const prev = existing.get(key);
        const stale = !prev?.checkedAt || prev.checkedAt < recheckBefore;
        if (!prev || (stale && prev.checkedAt)) {
            // Новый клиент или пора посмотреть заново — в очередь.
            rows.push({
                client_key: key,
                client_name: r.client_name ?? '',
                dev_candidate: snapshot,
                dev_queued_at: nowIso,
                dev_checked_at: null,
                dev_fit: null,
            });
            queued += 1;
        } else {
            // Решение Анны в силе, обновляем только снимок (суммы, карточки группы).
            const next = keepContactOrder(snapshot, prev.candidate);
            if (stable(prev.candidate) === stable(next)) continue;
            rows.push({ client_key: key, client_name: r.client_name ?? '', dev_candidate: next });
            refreshed += 1;
        }
    }

    // Строки разной формы — пишем двумя пачками, чтобы не затирать незаданные колонки.
    const full = rows.filter((r) => 'dev_queued_at' in r);
    const partial = rows.filter((r) => !('dev_queued_at' in r));
    for (const batch of [full, partial]) {
        for (let i = 0; i < batch.length; i += 500) {
            const { error: upErr } = await supabase
                .from('sales_client_insight')
                .upsert(batch.slice(i, i + 500), { onConflict: 'client_key' });
            if (upErr) throw new Error(`Очередь Анны не записалась: ${upErr.message}`);
        }
    }

    // Ушёл из пула (купил снова, компания закрылась) — из развития убираем.
    // Только если пул прочитан целиком, иначе потеряем тех, кто не влез.
    let left = 0;
    if (pool.length < POOL_LIMIT) {
        const gone = Array.from(existing.keys()).filter((k) => !inPool.has(k));
        for (let i = 0; i < gone.length; i += 200) {
            const { error: goneErr } = await supabase
                .from('sales_client_insight')
                .update({ dev_candidate: null })
                .in('client_key', gone.slice(i, i + 200));
            if (goneErr) throw new Error(goneErr.message);
        }
        left = gone.length;
    }

    await supabase.from('sales_rop_settings').upsert(
        { key: SCANNED_AT_KEY, value: nowIso, comment: 'Служебное: когда Анна последний раз брала пул развития.', updated_at: nowIso },
        { onConflict: 'key' },
    );
    return { pool: pool.length, queued, refreshed, left };
}

/** Сколько заказов клиента показывать списком и сколько символов — разбор последнего. */
const MAX_ORDERS = 15;
const LAST_ORDER_CHARS = 9000;

const money = (n: unknown) => `${formatIntRu(Math.round(Number(n ?? 0)))} ₽`;

/**
 * Досье клиента для Анны — прямо из заказов всех карточек клиента (группа,
 * дубли по ИНН). Сводка покупок `sales_client_purchases_mv` для этого не годится:
 * 14.12.2026 по клиенту с 59 покупками она показала одну, и Анна отказала
 * «разовой покупке».
 */
async function buildClientDossier(s: DevCandidateSnapshot, catalog: string[]): Promise<string | null> {
    const cards = (s.card_ids ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
    if (!cards.length) return null;
    const [{ data: orders }, statusNames] = await Promise.all([
        supabase
            .from('orders')
            .select('order_id, number, status, created_at, totalsumm, items_text, contragent_name, customer_name')
            .in('customer_id', cards)
            .is('crm_deleted_at', null)
            .order('created_at', { ascending: false })
            .limit(MAX_ORDERS),
        loadStatusNames(),
    ]);
    const list = (orders ?? []) as any[];
    const own = (s.own_categories ?? []).filter(Boolean);
    const names = (s.entity_names ?? []).filter(Boolean);

    const lines = [
        `Сегодня: ${new Date().toISOString().slice(0, 10)}`,
        '',
        '## КЛИЕНТ',
        `- Клиент: ${s.client_name ?? ''}`,
        Number(s.entities ?? 1) > 1 && names.length ? `- Группа из ${s.entities} юрлиц: ${names.join(', ')}` : null,
        `- Сфера деятельности: ${s.sphere_name ?? 'не указана'}`,
        `- Состоявшихся покупок (все юрлица клиента): ${s.orders_count ?? 0} на ${money(s.total_summ)}`,
        s.last_purchase_on ? `- Последняя покупка: ${s.last_purchase_on}` : null,
        own.length ? `- Что брал по категориям: ${own.join(', ')}` : null,
        '',
        `## ЗАКАЗЫ КЛИЕНТА (свежие сверху, показано ${list.length})`,
        ...(list.length
            ? list.map((o) => `- №${o.number} от ${String(o.created_at ?? '').slice(0, 10)}, «${statusNames.get(String(o.status)) || o.status}», ${money(o.totalsumm)}${o.items_text ? `: ${String(o.items_text).slice(0, 300)}` : ''}`)
            : ['нет']),
    ].filter((x) => x !== null) as string[];

    // Последний заказ — подробно: лента комментария менеджера и живые разговоры.
    // Там и «не звоните больше», и «через год расширяемся».
    const lastOrderId = Number(s.last_order_id ?? list[0]?.order_id);
    if (Number.isFinite(lastOrderId) && lastOrderId > 0) {
        const input = await buildInsightInput(lastOrderId).catch(() => null);
        if (input) {
            const text = input.userPrompt.length > LAST_ORDER_CHARS
                ? `${input.userPrompt.slice(0, LAST_ORDER_CHARS)} …[обрезано]`
                : input.userPrompt;
            lines.push('', '## ПОСЛЕДНИЙ ЗАКАЗ ПОДРОБНО', text);
            if (input.staffNames.length) lines.push('', `Наши сотрудники (это не клиент): ${input.staffNames.join(', ')}`);
        }
    }
    lines.push('', `Что мы производим: ${catalog.join(', ')}`);
    return lines.join('\n');
}

/** Шаг 2: Анна решает по одному клиенту. null — решить не смогла (нет досье, модель молчит). */
async function decide(
    snapshot: DevCandidateSnapshot,
    prompt: { system_prompt: string; model: string | null; temperature: number | null; max_tokens: number | null },
    catalog: string[],
): Promise<{ fit: boolean; stop: boolean; reason: string } | null> {
    const text = await buildClientDossier(snapshot, catalog);
    if (!text) return null;

    const openai = getOpenAIClient();
    const completion = await openai.chat.completions.create({
        model: prompt.model || MODELS.fast,
        temperature: Number(prompt.temperature ?? 0.2),
        max_tokens: Number(prompt.max_tokens ?? 300),
        response_format: { type: 'json_object' },
        messages: [
            { role: 'system', content: prompt.system_prompt },
            { role: 'user', content: text },
        ],
    });
    await recordAiUsage({
        agentId: AiAgent.ANNA,
        model: completion.model,
        usage: completion.usage,
        purpose: 'anna_client_dev_fit',
    }).catch(() => null);

    const raw = completion.choices[0]?.message?.content;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed.fit !== 'boolean') return null;
    const reason = String(parsed.reason ?? '').trim();
    if (!reason) return null;
    return { fit: parsed.fit, stop: parsed.stop === true, reason };
}

/** Один запуск Анны: при необходимости обновить очередь, затем разобрать порцию. */
export async function runAnnaClientDev(opts: { batch?: number; now?: Date } = {}): Promise<AnnaClientDevResult> {
    const now = opts.now ?? new Date();
    const result: AnnaClientDevResult = { scanned: null, checked: 0, fit: 0, notFit: 0, failed: 0, queueLeft: 0 };

    const lastScan = await readSetting(SCANNED_AT_KEY);
    if (!lastScan || now.getTime() - new Date(lastScan).getTime() > SCAN_EVERY_HOURS * 3_600_000) {
        // На холодном диске отбор пула бывает дольше лимита базы (8 с).
        // Не вышло — разбираем то, что уже в очереди; отбор повторится через
        // 15 минут, когда данные уже в памяти базы.
        try {
            result.scanned = await scanClientDevPool(now);
        } catch (e: any) {
            result.scanError = String(e?.message ?? e);
        }
    }

    if (!isOpenAIConfigured()) throw new Error('Модель не подключена: нет ключа OpenAI.');
    const { data: prompt } = await supabase
        .from('ai_prompts')
        .select('system_prompt, model, temperature, max_tokens')
        .eq('key', 'anna_client_dev_fit')
        .eq('is_active', true)
        .maybeSingle();
    if (!prompt) throw new Error('Нет инструкции Анны для отбора (ai_prompts: anna_client_dev_fit).');

    const batchSetting = Number(await readSetting('client_dev_anna_batch'));
    const batch = Math.max(0, Math.round(opts.batch ?? (Number.isFinite(batchSetting) && batchSetting > 0 ? batchSetting : 20)));

    const { data: queue, error } = await supabase
        .from('sales_client_insight')
        .select('client_key, dev_candidate')
        .not('dev_candidate', 'is', null)
        .is('dev_checked_at', null)
        .order('dev_queued_at', { ascending: true })
        .limit(batch);
    if (error) throw new Error(error.message);

    const catalog = await catalogCategories();
    const started = Date.now();
    for (const row of (queue ?? []) as any[]) {
        if (Date.now() - started > TIME_BUDGET_MS) break;
        const clientKey = String(row.client_key);
        let decision: { fit: boolean; stop: boolean; reason: string } | null = null;
        try {
            decision = await decide(row.dev_candidate as DevCandidateSnapshot, prompt as any, catalog);
        } catch {
            decision = null;
        }
        // Не смогла решить — всё равно отмечаем разобранным, с честной причиной:
        // иначе один «битый» клиент будет стоять первым в очереди вечно.
        // Через RECHECK_DAYS он вернётся в очередь сам.
        const payload = decision
            ? { dev_fit: decision.fit, dev_stop: decision.stop, dev_reason: decision.reason }
            : { dev_fit: false, dev_reason: 'Анна не смогла разобрать клиента: досье не собралось или модель не ответила.' };
        const { error: upErr } = await supabase
            .from('sales_client_insight')
            .update({ ...payload, dev_checked_at: new Date().toISOString() })
            .eq('client_key', clientKey);
        if (upErr) throw new Error(upErr.message);
        result.checked += 1;
        if (!decision) result.failed += 1;
        else if (decision.fit) result.fit += 1;
        else result.notFit += 1;
    }

    const { count } = await supabase
        .from('sales_client_insight')
        .select('client_key', { count: 'exact', head: true })
        .not('dev_candidate', 'is', null)
        .is('dev_checked_at', null);
    result.queueLeft = count ?? 0;
    return result;
}

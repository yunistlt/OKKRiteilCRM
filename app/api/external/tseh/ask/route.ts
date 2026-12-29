/**
 * Вопрос Роману (РОП) на планёрке в ЦехУспехе — ответ по базе ОКК.
 *
 * Андрей, 21.12.2026: «подключи его к данным ОКК». В созвоне ЦУ Роман говорит голосом
 * GPT-Live; когда коллега спрашивает цифру, которой нет в докладе, голосовая модель
 * делегирует вопрос, ЦУ присылает его сюда, ответ Роман произносит вслух.
 *
 * Только чтение: те же аналитические инструменты, что у консультанта (заказы по статусам
 * и периодам, досье заказа, досье клиента, грейды, калькулятор), с правами РОПа — по всему отделу.
 * Плюс разбор по каждому менеджеру и прогноз по воронке — тот же расчёт, что у Романа в ОКК
 * (lib/sales-rop/planerka.ts). Андрей, 21.12.2026: по людям называть всё, включая зарплату.
 * Задачи, письма, звонки не ставятся — только читаем.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { AiAgent, recordAiUsage } from '@/lib/ai-usage';
import { modelTuning } from '@/lib/ai/model-compat';
import { buildConsultantTools, executeConsultantTool } from '@/lib/consultant-tools';
import { ORDERS_TOOLS } from '@/lib/okk-consultant-orders-tools';
import { CLIENT_DOSSIER_TOOL_NAME } from '@/lib/okk-consultant-client-dossier';
import { ROP_NAME } from '@/lib/sales-rop/format';
import { loadStatusDirectory, type StatusDirectoryRow } from '@/lib/own-crm/status-code';
import { logAssistantDialog } from '@/lib/assistant/dialog-log';
import { supabase } from '@/utils/supabase';
import { searchConsultantKnowledge, formatConsultantKnowledgeContext } from '@/lib/okk-consultant-ai';
import { loadFunnelForecast, loadManagersReport } from '@/lib/sales-rop/planerka';
import { loadChiefShared, loadSettings } from '@/lib/sales-rop/service';
import { MODELS } from '@/lib/ai/models';

const MANAGERS_TOOL = {
    type: 'function' as const,
    function: {
        name: 'managers_report',
        description: 'Разбор по каждому менеджеру за текущий месяц и прошлую неделю: личный план и факт продаж без НДС, % плана, ' +
            'заявки и сделки, конверсия, оценка качества и доля скрипта, быстрый контакт, начисленная зарплата (итог, оклад, премия, бонус за конверсию), ' +
            'работа за неделю (задачи и % отработки, звонки, письма, сдвинутые заказы) и вердикт РОПа по нагрузке с причиной. ' +
            'name — фамилия или имя, чтобы взять одного; без него — все.',
        parameters: { type: 'object', properties: { name: { type: 'string', description: 'Имя или фамилия менеджера.' } } },
    },
};
const FUNNEL_TOOL = {
    type: 'function' as const,
    function: {
        name: 'funnel_forecast',
        description: 'Прогноз выполнения плана месяца по воронке: факт без НДС + заказы на этапе оплаты (счёт на оплате, договор согласован), ' +
            'каждый с долей, которая по истории ОКК доходит до производства за оставшиеся дни. Отдаёт план, факт, прогноз, суммы по этапам, ' +
            'историческую долю оплаты и сколько счетов зависло дольше 30 дней.',
        parameters: { type: 'object', properties: {} },
    },
};

/**
 * «Сколько заказов сейчас в производстве» — срез ТЕКУЩИХ статусов. Инструмент консультанта
 * считает только по датам и фильтрует статус подстрокой названия, поэтому на планёрке
 * Роман просил «точную формулировку статуса» (Андрей, тест 21.12.2026). Здесь этап или
 * статус выбирается по справочнику доски, названия которого модель видит в подсказке.
 */
const ORDERS_NOW_TOOL = {
    type: 'function' as const,
    function: {
        name: 'orders_now',
        description: 'Сколько заказов СЕЙЧАС стоит в этапе или статусе и на какую сумму (без периода — текущее состояние). ' +
            'stage — название этапа из справочника ниже, status — название статуса; можно одно из двух. ' +
            'Без обоих — по всем рабочим статусам, с разбивкой по этапам.',
        parameters: {
            type: 'object',
            properties: {
                stage: { type: 'string', description: 'Этап (группа статусов) — как в справочнике.' },
                status: { type: 'string', description: 'Статус — как в справочнике.' },
            },
        },
    },
};

async function ordersNow(args: any, dir: StatusDirectoryRow[]) {
    const norm = (x: unknown) => String(x ?? '').trim().toLowerCase();
    const stage = norm(args?.stage), status = norm(args?.status);
    const picked = dir.filter((r) =>
        status ? norm(r.name) === status || norm(r.name).includes(status)
            : stage ? norm(r.groupName) === stage || norm(r.groupName).includes(stage)
                : r.isWorking);
    if (!picked.length) return { available: false, reason: 'Такого этапа или статуса в справочнике нет', stages: Array.from(new Set(dir.map((r) => r.groupName).filter(Boolean))) };
    const codeTo = new Map<string, StatusDirectoryRow>();
    for (const r of picked) { codeTo.set(r.code, r); if (r.externalCode) codeTo.set(r.externalCode, r); }
    const { data, error } = await supabase.from('orders').select('status, totalsumm')
        .in('status', Array.from(codeTo.keys())).is('crm_deleted_at', null).limit(10000);
    if (error) return { available: false, reason: error.message };
    const by = new Map<string, { count: number; sum: number }>();
    let count = 0, sum = 0;
    for (const o of (data ?? []) as any[]) {
        const r = codeTo.get(String(o.status)); if (!r) continue;
        const key = stage || status ? r.name : (r.groupName || r.name);
        const cur = by.get(key) ?? { count: 0, sum: 0 };
        cur.count += 1; cur.sum += Number(o.totalsumm) || 0; by.set(key, cur);
        count += 1; sum += Number(o.totalsumm) || 0;
    }
    return { count, sum_rub: Math.round(sum), breakdown: Object.fromEntries(Array.from(by, ([k, v]) => [k, { count: v.count, sum_rub: Math.round(v.sum) }])),
             note: 'Текущее состояние заказов; суммы — полные суммы заказов с НДС.' };
}

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function managersReport(args: any, today: string) {
    const { managers } = await loadManagersReport(today);
    const q = String(args?.name ?? '').trim().toLowerCase();
    const picked = q ? managers.filter((m) => m.name.toLowerCase().split(/\s+/).some((p) => p.startsWith(q) || q.startsWith(p))) : managers;
    return picked.length ? { managers: picked } : { available: false, reason: 'Такого менеджера в отделе нет', names: managers.map((m) => m.name) };
}

async function funnelForecast(today: string) {
    const shared = await loadChiefShared(today, await loadSettings());
    const f = await loadFunnelForecast(today, shared.departmentFact);
    const plan = Math.round(shared.departmentPlan);
    return f ? { plan, ...f, forecastPct: plan > 0 ? Math.round((f.forecast / plan) * 100) : null } : { available: false, reason: 'Нет этапа оплаты в справочнике' };
}

const MODEL = MODELS.tools;
const MAX_STEPS = 8;          // вопрос на планёрке — не расследование: ответ нужен за секунды
const DEADLINE_MS = 25_000;   // дальше пауза в созвоне становится неловкой — отвечаем, что есть
const MAX_CHARS = 600;        // ответ произносят вслух

const ORDER_NAMES = new Set<string>(ORDERS_TOOLS.map((t) => t.function.name));
const ALLOWED = new Set<string>([
    'calc',
    ...ORDERS_TOOLS.map((t) => t.function.name),
    'order_dossier',
    CLIENT_DOSSIER_TOOL_NAME,
    'team_grades',
    'orders_find',
]);

export async function POST(req: NextRequest) {
    const key = process.env.TSEH_API_KEY;
    const given = req.headers.get('x-api-key');
    if (!key || !given || given !== key) {
        return NextResponse.json({ error: 'Доступ запрещён' }, { status: 401 });
    }
    if (!isOpenAIConfigured()) return NextResponse.json({ answer: 'Модель в ОКК не настроена — ответить не могу.' });

    const body = await req.json().catch(() => ({}));
    const question = String(body?.question || '').trim().slice(0, 1500);
    const heard = String(body?.context || '').trim().slice(-2000);
    if (!question) return NextResponse.json({ error: 'Нет вопроса' }, { status: 400 });

    const ctx = { userRole: 'rop', retailCrmManagerId: null } as any;
    const dir = await loadStatusDirectory().catch(() => [] as StatusDirectoryRow[]);
    const tools = [ORDERS_NOW_TOOL, MANAGERS_TOOL, FUNNEL_TOOL, ...buildConsultantTools(ctx).filter((t: any) => ALLOWED.has(t?.function?.name))];
    // Справочник этапов и статусов — чтобы модель брала точные названия, а не просила их у людей.
    const stages = new Map<string, string[]>();
    for (const r of dir) { const g = r.groupName || 'Без этапа'; stages.set(g, [...(stages.get(g) ?? []), r.name]); }
    const directory = Array.from(stages, ([g, list]) => `${g}: ${list.join(', ')}`).join('\n');
    const used: string[] = [];
    // База знаний ОКК (RAG) — как у консультанта: регламенты, продукция, правила отдела (Андрей, 21.12.2026).
    const hits = await searchConsultantKnowledge(question).catch(() => []);
    const knowledge = hits.length ? formatConsultantKnowledgeContext(hits as any) : '';
    const now = new Date(Date.now() + 4 * 3600_000);
    const today = now.toISOString().slice(0, 10);
    const messages: any[] = [
        {
            role: 'system',
            content:
                `Ты ${ROP_NAME}, руководитель отдела продаж завода. Тебя спросили на планёрке, ответ прозвучит вслух. ` +
                `Сегодня ${now.toISOString().slice(0, 10)}. Даты в инструменты — ГГГГ-ММ-ДД. ` +
                'Отвечай по данным инструментов, одной-тремя короткими фразами, числа словами не расписывай — цифрами. ' +
                'Без markdown, без списков. Чего в данных нет — так и скажи, не придумывай. ' +
                'Никогда не проси уточнить формулировку статуса: выбери ближайший этап или статус из справочника сам и назови, по какому считал. ' +
                '«Сейчас», «в работе», «стоит в …» — это orders_now; «передали в производство за период», средний чек, суммы за период — orders_aggregate. ' +
                'Про конкретного менеджера (план, продажи, конверсия, зарплата, слабые стороны) — managers_report; называй всё, включая зарплату: так решил собственник. ' +
                'Слабую сторону называй по цифрам (низкая отработка задач, мало звонков, низкая конверсия, отставание от плана) и что с ней делать. ' +
                'Прогноз месяца — только funnel_forecast (по счетам и договорам на оплате), не линией по темпу; называй факт, сколько ждём со счетов, прогноз и % плана, суммы в миллионах с одним знаком. ' +
                'Суммы заказов в инструментах — полные суммы заказов с НДС; план и выручку отдела без НДС ты уже назвал в докладе — их не пересчитывай. ' +
                // Без периода инструмент заказов перебирает всю базу: падает по таймауту и упирается в 1000 строк.
                'В инструменты заказов ВСЕГДА передавай период (date_from/date_to или months_back); не сказано какой — текущий месяц.' +
                (knowledge ? `\n\nИз базы знаний ОКК (используй, если вопрос о правилах, продукции, регламентах):\n${knowledge}` : '') +
                (directory ? `\n\nЭтапы и статусы заказов (справочник доски):\n${directory}` : '') +
                (heard ? `\n\nЧто говорили на планёрке перед вопросом:\n${heard}` : ''),
        },
        { role: 'user', content: question },
    ];

    const openai = getOpenAIClient();
    const started = Date.now();
    try {
        for (let i = 0; i < MAX_STEPS; i += 1) {
            const last = i === MAX_STEPS - 1 || Date.now() - started > DEADLINE_MS;
            const completion = await openai.chat.completions.create({
                model: MODEL,
                ...modelTuning({ model: MODEL, maxTokens: 400, temperature: 0.2 }),
                messages,
                ...(last ? {} : { tools }),
            } as any);
            await recordAiUsage({ agentId: AiAgent.SALES_ANALYST, model: completion.model, usage: completion.usage, purpose: 'ropii_planerka' })
                .catch(() => null);
            const msg = completion.choices[0]?.message;
            if (!msg) break;
            if (msg.tool_calls?.length && !last) {
                messages.push(msg);
                for (const call of msg.tool_calls) {
                    const name = (call as any).function?.name as string;
                    let args: any = {};
                    try { args = JSON.parse((call as any).function?.arguments || '{}'); } catch { args = {}; }
                    // Страховка: без периода инструмент заказов отвечает по всей базе (1000 строк, таймаут) —
                    // вслух прозвучала бы неверная цифра. Не указан период — текущий месяц.
                    if (ORDER_NAMES.has(name) && !args.date_from && !args.months_back) {
                        args.date_from = `${today.slice(0, 7)}-01`;
                        args.date_to = args.date_to || today;
                    }
                    used.push(name);
                    const result = name === 'orders_now'
                        ? await ordersNow(args, dir).catch((e: any) => ({ available: false, reason: e.message }))
                        : name === 'managers_report'
                        ? await managersReport(args, today).catch((e: any) => ({ available: false, reason: e.message }))
                        : name === 'funnel_forecast'
                        ? await funnelForecast(today).catch((e: any) => ({ available: false, reason: e.message }))
                        : ALLOWED.has(name)
                        ? await executeConsultantTool(name, args, ctx).catch((e: any) => ({ available: false, reason: e.message }))
                        : { available: false, reason: 'Инструмент не подключён' };
                    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 12000) });
                }
                continue;
            }
            const text = (msg.content || '').trim().slice(0, MAX_CHARS);
            // В журнал диалогов ОКК (экран аудита консультанта): разговор с планёрки можно разобрать.
            void logAssistantDialog({ channel: 'web', intent: 'ropii_planerka', username: 'Планёрка ЦУ', question, answer: text,
                                      model: completion.model, tools: used, latencyMs: Date.now() - started }).catch(() => null);
            return NextResponse.json({ answer: text, ms: Date.now() - started });
        }
        return NextResponse.json({ answer: 'Быстро найти не получилось — посмотрю после планёрки.', ms: Date.now() - started });
    } catch (e: any) {
        console.error('[tseh/ask]', e?.message);
        return NextResponse.json({ answer: 'Сейчас не могу достать данные из ОКК.' }, { status: 200 });
    }
}

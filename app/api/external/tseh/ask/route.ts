/**
 * Вопрос Роману (РОП) на планёрке в ЦехУспехе — ответ по базе ОКК.
 *
 * Андрей, 21.12.2026: «подключи его к данным ОКК». В созвоне ЦУ Роман говорит голосом
 * GPT-Live; когда коллега спрашивает цифру, которой нет в докладе, голосовая модель
 * делегирует вопрос, ЦУ присылает его сюда, ответ Роман произносит вслух.
 *
 * Только чтение: те же аналитические инструменты, что у консультанта (заказы по статусам
 * и периодам, досье заказа, досье клиента, калькулятор), с правами РОПа — по всему отделу.
 * Задачи, письма, звонки, зарплаты — не подключены: на планёрке их слышат все.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { AiAgent, recordAiUsage } from '@/lib/ai-usage';
import { modelTuning } from '@/lib/ai/model-compat';
import { buildConsultantTools, executeConsultantTool } from '@/lib/consultant-tools';
import { ORDERS_TOOLS } from '@/lib/okk-consultant-orders-tools';
import { CLIENT_DOSSIER_TOOL_NAME } from '@/lib/okk-consultant-client-dossier';
import { ROP_NAME } from '@/lib/sales-rop/format';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MODEL = 'gpt-4o';
const MAX_STEPS = 6;          // вопрос на планёрке — не расследование: ответ нужен за секунды
const DEADLINE_MS = 25_000;   // дальше пауза в созвоне становится неловкой — отвечаем, что есть
const MAX_CHARS = 600;        // ответ произносят вслух

const ORDER_NAMES = new Set<string>(ORDERS_TOOLS.map((t) => t.function.name));
const ALLOWED = new Set<string>([
    'calc',
    ...ORDERS_TOOLS.map((t) => t.function.name),
    'order_dossier',
    CLIENT_DOSSIER_TOOL_NAME,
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
    const tools = buildConsultantTools(ctx).filter((t: any) => ALLOWED.has(t?.function?.name));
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
                'Зарплаты и личные оценки сотрудников не называешь. ' +
                'Суммы заказов в инструментах — полные суммы заказов с НДС; план и выручку отдела без НДС ты уже назвал в докладе — их не пересчитывай. ' +
                // Без периода инструмент заказов перебирает всю базу: падает по таймауту и упирается в 1000 строк.
                'В инструменты заказов ВСЕГДА передавай период (date_from/date_to или months_back); не сказано какой — текущий месяц.' +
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
                    const result = ALLOWED.has(name)
                        ? await executeConsultantTool(name, args, ctx).catch((e: any) => ({ available: false, reason: e.message }))
                        : { available: false, reason: 'Инструмент не подключён' };
                    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 12000) });
                }
                continue;
            }
            const text = (msg.content || '').trim();
            return NextResponse.json({ answer: text.slice(0, MAX_CHARS), ms: Date.now() - started });
        }
        return NextResponse.json({ answer: 'Быстро найти не получилось — посмотрю после планёрки.', ms: Date.now() - started });
    } catch (e: any) {
        console.error('[tseh/ask]', e?.message);
        return NextResponse.json({ answer: 'Сейчас не могу достать данные из ОКК.' }, { status: 200 });
    }
}

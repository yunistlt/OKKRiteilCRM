import { supabase } from '@/utils/supabase';
import { getOpenAIClient, isOpenAIConfigured } from '@/utils/openai';
import { AiAgent, recordAiUsage } from '@/lib/ai-usage';
import { modelTuning } from '@/lib/ai/model-compat';
import { logAssistantDialog } from '@/lib/assistant/dialog-log';
import {
    formatConsultantKnowledgeContext,
    getConsultantPromptConfig,
    searchConsultantKnowledge,
} from '@/lib/okk-consultant-ai';
import { buildConsultantTools, executeConsultantTool } from '@/lib/consultant-tools';
import { MY_DAY_TOOLS, MY_DAY_TOOL_NAMES, executeMyDayTool } from '@/lib/sales-rop/my-day-tools';
import {
    ASSISTANT_ACTION_TOOLS,
    ASSISTANT_ACTION_TOOL_NAMES,
    executeAssistantActionTool,
} from '@/lib/assistant/action-tools';
import { MODELS } from '@/lib/ai/models';

// Семён в личке у менеджера.
//
// Мозг не новый: тот же промпт, те же знания, те же инструменты, что и в
// консультанте ОКК. Разный только канал — и от канала зависит форма ответа.
// В интерфейсе можно развернуть таблицу и три абзаца, в телефоне читают пять
// строк, поэтому здесь ответ короче и без разметки, которую Telegram не покажет.
//
// Кто может спрашивать: только менеджеры, которым бот шлёт планы. Это не
// скупость, а безопасность — у Семёна есть инструменты по заказам и зарплате,
// и отвечать ими случайному человеку, написавшему боту, нельзя.

// Столько же кругов работы инструментами, сколько у Тамары: на «почему у меня
// двадцать, а не тридцать пять» шести вызовов не хватало, и Семён отвечал
// «не смог собрать ответ», хотя данные были в трёх запросах от него.
const MAX_TOOL_ITERATIONS = 30;
const MAX_ANSWER_CHARS = 1400;
const DEFAULT_MAX_TOKENS = 900;

export type AskResult = { reply: string; usedTools: string[]; model: string | null };

/** Менеджер по chat_id: отвечаем только тем, кого знаем. */
export async function managerByChat(chatId: string): Promise<{ managerId: number; name: string } | null> {
    const { data } = await supabase
        .from('sales_rop_manager')
        .select('manager_id')
        .eq('telegram_chat_id', String(chatId))
        .eq('is_active', true)
        .maybeSingle();
    if (!data) return null;

    const { data: m } = await supabase
        .from('managers')
        .select('id, first_name, last_name')
        .eq('id', data.manager_id)
        .maybeSingle();

    return {
        managerId: Number(data.manager_id),
        name: m ? `${m.last_name ?? ''} ${m.first_name ?? ''}`.trim() : String(data.manager_id),
    };
}

async function loadManagerPrompt(key: string): Promise<{ systemPrompt: string; model: string; temperature: number; maxTokens: number }> {
    const { data } = await supabase
        .from('ai_prompts')
        .select('system_prompt, model, temperature, max_tokens')
        .eq('key', key)
        .eq('is_active', true)
        .maybeSingle();
    if (data) {
        return {
            systemPrompt: data.system_prompt,
            model: data.model || MODELS.tools,
            temperature: Number(data.temperature ?? 0.3),
            maxTokens: Number(data.max_tokens ?? DEFAULT_MAX_TOKENS),
        };
    }
    // Промпта нет — берём общий, он хотя бы не выдумывает.
    const fallback = await getConsultantPromptConfig('okk_consultant_global_chat');
    return {
        systemPrompt: fallback.systemPrompt,
        model: fallback.model,
        temperature: fallback.temperature,
        maxTokens: DEFAULT_MAX_TOKENS,
    };
}

export async function askSemen(params: {
    question: string;
    managerId: number;
    managerName: string;
    /** Ключ промпта: у заметки в карточку своя форма и свои запреты. */
    promptKey?: 'semen_manager_chat' | 'sales_order_note';
}): Promise<AskResult> {
    if (!isOpenAIConfigured()) {
        return { reply: 'Модель не настроена — не могу ответить.', usedTools: [], model: null };
    }

    // Свой промпт для этого канала. Глобальный промпт Семёна написан для
    // консультанта по системе и на вопрос «сколько счетов на оплате» отвечает
    // «в базе знаний не нашлось» — в вебе это правильно, в личке это тупик.
    const prompt = await loadManagerPrompt(params.promptKey ?? 'semen_manager_chat');
    const hits = await searchConsultantKnowledge(params.question).catch(() => []);

    const ctx = { retailCrmManagerId: params.managerId, role: 'manager' } as any;
    // Разбор собственного дня: цифра, которую нельзя разложить, вызывает спор,
    // а не работу.
    // Заметка в карточку — односторонняя запись, там действовать не от кого и нечем:
    // подтверждать некому, поэтому инструменты действий подключаем только в личном чате.
    const canAct = (params.promptKey ?? 'semen_manager_chat') === 'semen_manager_chat';
    const tools = [
        ...buildConsultantTools(ctx),
        ...MY_DAY_TOOLS,
        ...(canAct ? ASSISTANT_ACTION_TOOLS : []),
    ];

    // Без этой строки модель не знает, какое сегодня число, и на вопрос про
    // «28 августа» уходит смотреть выходной день, отвечая «звонков не было».
    const now = new Date(Date.now() + 4 * 3600_000);
    const todayLine =
        `Сегодня ${now.toISOString().slice(0, 10)}, ` +
        `${now.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })}. ` +
        'Даты в инструменты передавай в виде ГГГГ-ММ-ДД.';

    const messages: any[] = [
        {
            role: 'system',
            content:
                `${prompt.systemPrompt}\n\n${todayLine}\n\n` +
                (params.promptKey === 'sales_order_note'
                    ? ''
                    : `Ты отвечаешь ${params.managerName} в личном чате Telegram. Пиши коротко: пять-шесть строк, без таблиц и без markdown-разметки — её тут не видно. `) +
                '\n\n' +
                formatConsultantKnowledgeContext(hits as any),
        },
        { role: 'user', content: params.question },
    ];

    const openai = getOpenAIClient();
    const usedTools: string[] = [];
    let model: string | null = null;
    const startedAt = Date.now();
    let promptTokens = 0;
    let completionTokens = 0;

    for (let i = 0; i < MAX_TOOL_ITERATIONS; i += 1) {
        const completion = await openai.chat.completions.create({
            model: prompt.model || MODELS.tools,
            // Новые модели требуют другой набор параметров, иначе запрос падает с 400
            // и разговор молча перестаёт работать — см. lib/ai/model-compat.
            ...modelTuning({
                model: prompt.model || MODELS.tools,
                maxTokens: prompt.maxTokens,
                temperature: Number(prompt.temperature ?? 0.3),
            }),
            messages,
            tools: tools as any,
        } as any);

        model = completion.model;
        promptTokens += completion.usage?.prompt_tokens ?? 0;
        completionTokens += completion.usage?.completion_tokens ?? 0;
        await recordAiUsage({
            agentId: AiAgent.SEMEN,
            model: completion.model,
            usage: completion.usage,
            purpose: 'semen_telegram',
        }).catch(() => null);

        const choice = completion.choices[0]?.message;
        if (!choice) break;

        if (choice.tool_calls?.length) {
            messages.push(choice);
            for (const call of choice.tool_calls) {
                const name = (call as any).function?.name as string;
                let args: any = {};
                try {
                    args = JSON.parse((call as any).function?.arguments || '{}');
                } catch {
                    args = {};
                }
                usedTools.push(name);
                const result = await (
                    ASSISTANT_ACTION_TOOL_NAMES.includes(name)
                        ? executeAssistantActionTool(name, args, { managerId: params.managerId })
                        : MY_DAY_TOOL_NAMES.has(name)
                            ? executeMyDayTool(name, args, params.managerId)
                            : executeConsultantTool(name, args, ctx)
                ).catch((e: any) => ({ available: false, reason: e.message }));
                messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
            }
            continue;
        }

        const text = (choice.content || '').trim();
        const reply = text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)}…` : text;

        // Разговор записываем целиком: без него судить об уме агента не по чему.
        // Запись не ждём и не даём ей уронить ответ человеку.
        void logAssistantDialog({
            channel: 'telegram',
            question: params.question,
            answer: reply,
            model,
            tools: usedTools,
            managerId: params.managerId,
            username: params.managerName,
            intent: params.promptKey ?? 'semen_manager_chat',
            promptTokens,
            completionTokens,
            latencyMs: Date.now() - startedAt,
        });

        return { reply, usedTools, model };
    }

    // Инструменты закончились, а ответа нет: честнее сказать это, чем выдать
    // последнюю реплику модели, которая обрывается на середине рассуждения.
    return { reply: 'Не смог собрать ответ по данным. Спроси иначе или назови номер заказа.', usedTools, model };
}

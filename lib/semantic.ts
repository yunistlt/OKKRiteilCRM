
// ОТВЕТСТВЕННЫЙ: АННА (Бизнес-аналитик) — Семантическая проверка текста и выявление смыслов.
import { getOpenAIClient } from '@/utils/openai';
import { recordAiUsage, AiAgent } from '@/lib/ai-usage';
import { cachedAiResult } from '@/lib/ai-cache';
import { MODELS } from '@/lib/ai/models';

// const openai = new OpenAI({
//     apiKey: process.env.OPENAI_API_KEY,
// });

export interface SemanticResult {
    is_violation: boolean;
    evidence: string | null;
    confidence: number;
    reasoning: string;
    // true = данных недостаточно, чтобы судить о нарушении. Нарушение НЕ фиксируется (не штрафуем).
    insufficient_data?: boolean;
}

export async function analyzeText(text: string, rulePrompt: string, contextDescription: string = 'Text Content'): Promise<SemanticResult> {
    if (!text || text.length < 2) {
        return { is_violation: false, evidence: null, confidence: 0, reasoning: 'Текст слишком короткий для анализа' };
    }

    // System Prompt for the Analyzer
    const systemPrompt = `
You are an AI Quality Assurance Auditor.
Your task is to analyze a text input (${contextDescription}) and check for specific violations based on a Rule Definition.

Input:
1. Rule Definition (what strictly constitutes a violation).
2. Input Text (${contextDescription}).

Output JSON (Strictly in Russian language):
{
  "is_violation": boolean, // TRUE если правило нарушено, FALSE в противном случае.
  "insufficient_data": boolean, // TRUE ТОЛЬКО если анализировать физически нечего: текст пустой/отсутствует, данные не синхронизированы. Это системное «нет данных», НЕ когда текст есть, но нарушения в нём нет.
  "evidence": string, // Цитата из текста, подтверждающая нарушение (на языке оригинала) или NULL если текста нет.
  "confidence": number, // от 0.0 до 1.0
  "reasoning": string // Краткое объяснение на РУССКОМ языке
}

CRITICAL: All reasoning, explanations and summary fields MUST BE IN RUSSIAN.
Be strict. If the text is ambiguous, bias towards NO violation (innocent until proven guilty) unless the rule says "Ensure X happened".
Если текст есть, но нарушения в нём нет — это is_violation=false (НЕ insufficient_data). insufficient_data=true оставь только для случая, когда анализировать нечего (нет текста/данные не синхронизированы).
    `;

    const userPrompt = `RULE: ${rulePrompt}\n\nINPUT TEXT:\n${text}`;

    try {
        // Правило и текст не менялись — ответ модели тот же. Берём его из кэша.
        const { value: result } = await cachedAiResult<any>({
            purpose: 'semantic_rule',
            keyParts: [systemPrompt, userPrompt],
            run: async () => {
                const openai = getOpenAIClient();
                const completion = await openai.chat.completions.create({
                    model: MODELS.fast, // Efficient model for analysis
                    messages: [
                        { role: "system", content: systemPrompt },
                        { role: "user", content: userPrompt }
                    ],
                    response_format: { type: "json_object" },
                    temperature: 0.1,
                });
                await recordAiUsage({ agentId: AiAgent.MAXIM, model: completion.model, usage: completion.usage, purpose: 'semantic_rule' });

                const content = completion.choices[0].message.content;
                if (!content) throw new Error('No content from LLM');

                return JSON.parse(content);
            },
        });

        const insufficient_data = Boolean(result.insufficient_data);
        return {
            // При недостатке данных нарушение не фиксируем — параметр не учитывается, а не штрафуется.
            is_violation: insufficient_data ? false : Boolean(result.is_violation),
            evidence: result.evidence,
            confidence: result.confidence,
            reasoning: result.reasoning,
            insufficient_data
        };

    } catch (e) {
        console.error('Semantic Analysis Error:', e);
        return { is_violation: false, evidence: null, confidence: 0, reasoning: 'Ошибка во время AI анализа. Проверьте логи.' };
    }
}

export async function analyzeTranscript(transcript: string, rulePrompt: string): Promise<SemanticResult> {
    return analyzeText(transcript, rulePrompt, 'Call Transcript');
}

export async function generateHumanNotification(managerName: string, orderId: string, ruleName: string, details: string, telegramUsername: string, senderPersona: 'anna' | 'igor'): Promise<string> {
    const signature = senderPersona === 'anna' ? '— Аня (Бизнес-аналитик)' : '— Игорь (Диспетчер)';
    // Заказ открывается у нас: заказы ведутся в ОКК, RetailCRM — архив на чтение.
    const appUrl = (process.env.NEXT_PUBLIC_APP_URL || 'https://okk.zmksoft.com').replace(/\/+$/, '');
    const orderLink = `${appUrl}/orders?order=${orderId}`;
    const genderRule = senderPersona === 'anna'
        ? 'You are Anna (a female). You MUST use feminine verbs for yourself (e.g., "Я заметила", "Я проверила", "Я нашла").'
        : 'You are Igor (a male). You MUST use masculine verbs for yourself (e.g., "Я заметил", "Я проверил", "Я нашел").';

    const systemPrompt = `
You are a caring but strict Head of Quality Control. ${genderRule}
Your task is to write a single short, human-like Telegram message to a manager about a violation they committed.

Structure of the message:
1. First line: EXACTLY the manager's tag: ${telegramUsername ? `@${telegramUsername}` : `@${managerName || 'manager'}`}
2. Second line: A friendly greeting (e.g., "${managerName}, привет! 👋").
3. Third line and onwards: Explanation of what exactly was violated in the order <a href="${orderLink}">#${orderId}</a>.

Requirements:
1. You MUST start the message with the tag on the first line.
2. The order number MUST be a clickable HTML link exactly in this format: <a href="${orderLink}">#${orderId}</a>.
3. Be EXPLICIT about what was violated. Use the rule name ("${ruleName}") and specific details ("${details}") to explain the mistake naturally.
4. DO NOT mention any penalty points or scores.
5. Add a friendly, motivational ending with relatable emojis.
6. Sign the message at the very end with: "${signature}"
7. The tone must be friendly, empathetic, but clear.
8. VARY YOUR RESPONSES. Do not use the exact same template.
9. The output string MUST be strictly valid HTML for Telegram's parse_mode="HTML" (only <b>, <i>, <a>, <code>, <pre> are allowed. NO markdown!).

Example 1:
${telegramUsername ? `@${telegramUsername}` : `@${managerName || 'manager'}`}
Оль, привет! 👋
${senderPersona === 'anna' ? 'Обратила' : 'Обратил'} внимание на заказ <a href="${appUrl}/orders?order=45818">#45818</a>. Там зафиксировано нарушение: "${ruleName}". По деталям: ${details}. Пожалуйста, поправь это 🙏😊
${signature}

Generate the HTML message now for manager "${managerName}" regarding order "${orderId}".
`;

    try {
        const openai = getOpenAIClient();
        const completion = await openai.chat.completions.create({
            model: MODELS.fast,
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: `Rule: ${ruleName}\nDetails: ${details}` }
            ],
            temperature: 0.8,
        });
        await recordAiUsage({ agentId: AiAgent.MAXIM, model: completion.model, usage: completion.usage, purpose: 'violation_notification' });

        const content = completion.choices[0].message.content;
        if (!content) throw new Error('No content from LLM');

        return content.trim();
    } catch (e) {
        console.error('Human Notification Generation Error:', e);
        return `⚠️ ${telegramUsername ? `@${telegramUsername}` : `@${managerName || 'manager'}`}, обратите внимание на заказ <a href="${orderLink}">#${orderId}</a>.\nПравило: ${ruleName}\nПодробности: ${details}\n${signature}`;
    }
}

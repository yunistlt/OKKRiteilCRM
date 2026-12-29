/**
 * Совместимость с новыми моделями OpenAI.
 *
 * Семейства gpt-5 и новее, а также o* ведут себя иначе: вместо `max_tokens` требуют
 * `max_completion_tokens`, а температуру принимают не всегда. Если послать им старый
 * набор параметров, запрос отвергается с 400 — и агент молча перестаёт отвечать.
 * Поэтому параметры собираются здесь, в одном месте.
 *
 * Проверка по имени, а не по списку: список пришлось бы дописывать к каждому релизу
 * модели, а забытая модель ломается не мягко.
 */
import { resolveModel } from '@/lib/ai/models';

export function isReasoningModel(model: string): boolean {
    return /^(gpt-([5-9]|\d{2,})|o[134])/i.test(String(model || '').trim());
}

/**
 * Параметры генерации под конкретную модель.
 *
 * @param reasoningEffort насколько глубоко рассуждать. 'none' — отвечать сразу, так
 * ведут себя обычные модели; для разбора и советов имеет смысл поднять.
 */
export function modelTuning(params: {
    model: string;
    maxTokens: number;
    temperature?: number;
    reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
}): Record<string, unknown> {
    if (isReasoningModel(params.model)) {
        return {
            max_completion_tokens: params.maxTokens,
            reasoning_effort: params.reasoningEffort ?? 'none',
        };
    }

    return {
        max_tokens: params.maxTokens,
        temperature: params.temperature ?? 0.3,
    };
}

/**
 * Приводит любой запрос chat.completions к виду, который примет модель. Через него
 * проходят все вызовы (utils/openai.ts), поэтому агент может писать привычные
 * max_tokens и temperature и не знать, какая модель стоит за ролью.
 *
 * Рассуждение по умолчанию выключено явно: у gpt-6 без этого поля включается
 * medium — ответ дороже, дольше и съедает лимит токенов.
 */
export function normalizeChatRequest(body: Record<string, any>): Record<string, any> {
    const model = resolveModel(body.model, { tools: Boolean(body.tools?.length) });
    const out: Record<string, any> = { ...body, model };
    if (!isReasoningModel(model)) return out;

    if (out.max_tokens != null) {
        out.max_completion_tokens ??= out.max_tokens;
        delete out.max_tokens;
    }
    out.reasoning_effort ??= 'none';

    // gpt-5* свою температуру не меняет; gpt-6* принимает её только без рассуждения.
    const takesSampling = !/^(gpt-5|o[134])/i.test(model) && out.reasoning_effort === 'none';
    if (!takesSampling) {
        delete out.temperature;
        delete out.top_p;
        delete out.logprobs;
        delete out.top_logprobs;
    }
    return out;
}

/** Модель отвергла температуру (400) — повторяем без неё, а не роняем агента. */
export function isSamplingRejected(error: any): boolean {
    return error?.status === 400 && /temperature|top_p/i.test(`${error?.param ?? ''} ${error?.message ?? ''}`);
}

const samplingRejectedBy = new Set<string>();

/** Отправка запроса с приведением параметров. `send` — настоящий вызов SDK. */
export async function sendChatRequest(
    send: (body: any, options?: any) => Promise<any>,
    body: Record<string, any>,
    options?: any,
): Promise<any> {
    const request = normalizeChatRequest(body);
    const { temperature, top_p, ...bare } = request;
    const hasSampling = temperature !== undefined || top_p !== undefined;
    if (!hasSampling || samplingRejectedBy.has(request.model)) return send(bare, options);
    try {
        return await send(request, options);
    } catch (error) {
        if (!isSamplingRejected(error)) throw error;
        samplingRejectedBy.add(request.model);
        console.warn(`[ai] ${request.model} не принимает температуру — дальше зовём без неё`);
        return send(bare, options);
    }
}

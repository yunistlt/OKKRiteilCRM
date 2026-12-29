/**
 * ЕДИНСТВЕННОЕ место, где названы модели OpenAI.
 *
 * Меняем модель — меняем одну строку здесь. В агентах пишем роль
 * (`MODELS.fast`), а не имя; сторож — tests/ai-models.test.ts.
 *
 * Экстренная замена без правки кода — переменной окружения AI_MODEL_<РОЛЬ>
 * (нужен повторный запуск сборки на Vercel). План отката: docs/ops/AI_MODELS.md.
 */
function pick(envName: string, fallback: string): string {
    return process.env[envName]?.trim() || fallback;
}

export const MODELS = {
    /** Массовые короткие задачи: метки, маршруты, извлечение полей, короткие тексты. */
    fast: pick('AI_MODEL_FAST', 'gpt-6-luna'),
    /** Где важна точность: сводки по заказу, оценка разговоров, юридические извлечения. */
    accurate: pick('AI_MODEL_ACCURATE', 'gpt-6.1-terra'),
    /** Ответы с инструментами через chat.completions: gpt-6.1-terra там инструменты не принимает. */
    tools: pick('AI_MODEL_TOOLS', 'gpt-5.5'),
    /** Рассуждение: письма Василисы, поручения, Семён. */
    reasoning: pick('AI_MODEL_REASONING', 'gpt-5.5'),
    /** Векторы знаний. Смена модели требует пересчёта всех векторов в базе. */
    embedding: 'text-embedding-3-small',
    /** Запасная расшифровка, когда не настроен свой сервер. OpenAI отключает её 26.02.2027. */
    transcription: 'whisper-1',
} as const;

/** Семейства, которые отключены или отключаются 14.01.2027. */
export function isRetiredModel(model: string): boolean {
    return /^(gpt-4|gpt-3\.5|chatgpt-4o)/i.test(model.trim());
}

/**
 * Какую модель звать на самом деле. Имена старых моделей ещё лежат в
 * ai_prompts.model и в переменных окружения (LEGAL_*_MODEL) — переводим их на
 * действующие здесь, чтобы забытая строка не роняла агента после отключения.
 */
export function resolveModel(model: string | null | undefined, opts: { tools?: boolean } = {}): string {
    const name = String(model || '').trim();
    let resolved = name || MODELS.fast;
    if (isRetiredModel(resolved)) {
        if (/mini|nano|3\.5/i.test(resolved)) resolved = MODELS.fast;
        else resolved = opts.tools ? MODELS.tools : MODELS.accurate;
    }
    // Инструменты в chat.completions эта модель не принимает — только Responses API.
    if (opts.tools && /^gpt-6(\.\d+)?-(terra|astra)|^gpt-6\.\d+-sol/i.test(resolved)) return MODELS.tools;
    return resolved;
}

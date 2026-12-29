import { execSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { MODELS, isRetiredModel, resolveModel } from '@/lib/ai/models';
import { normalizeChatRequest, sendChatRequest } from '@/lib/ai/model-compat';

describe('роли моделей', () => {
    it('ни одна роль не стоит на отключаемой модели', () => {
        for (const m of Object.values(MODELS)) expect(isRetiredModel(m), m).toBe(false);
    });

    it('старые имена из базы и переменных окружения переводятся на действующие', () => {
        expect(resolveModel('gpt-4o-mini')).toBe(MODELS.fast);
        expect(resolveModel('gpt-4.1-mini-2025-04-14')).toBe(MODELS.fast);
        expect(resolveModel('gpt-4o')).toBe(MODELS.accurate);
        expect(resolveModel('gpt-4.1')).toBe(MODELS.accurate);
        expect(resolveModel('gpt-5.5')).toBe('gpt-5.5');
        expect(resolveModel(null)).toBe(MODELS.fast);
    });

    it('с инструментами не уходим на модель, которая их в chat.completions не берёт', () => {
        expect(resolveModel('gpt-4o', { tools: true })).toBe(MODELS.tools);
        expect(resolveModel('gpt-6.1-terra', { tools: true })).toBe(MODELS.tools);
        expect(resolveModel('gpt-6-luna', { tools: true })).toBe('gpt-6-luna');
    });

    it('имена моделей живут только в lib/ai/models.ts', () => {
        const found = execSync(
            `git grep -nE "['\\"](gpt-[3-9]|whisper-|text-embedding-)" -- "lib/*.ts" "app/*.ts" "app/*.tsx" "utils/*.ts" "components/*.tsx" || true`,
            { encoding: 'utf8' },
        ).split('\n').filter((l) => l && !l.startsWith('lib/ai/models.ts'));
        expect(found).toEqual([]);
    });
});

describe('приведение параметров', () => {
    it('max_tokens переименован, рассуждение выключено явно', () => {
        const r = normalizeChatRequest({ model: 'gpt-4o-mini', max_tokens: 300, temperature: 0, messages: [] });
        expect(r).toMatchObject({ model: MODELS.fast, max_completion_tokens: 300, reasoning_effort: 'none', temperature: 0 });
        expect(r).not.toHaveProperty('max_tokens');
    });

    it('с рассуждением и у gpt-5 температура не уходит', () => {
        expect(normalizeChatRequest({ model: 'gpt-6-luna', temperature: 0, reasoning_effort: 'low' })).not.toHaveProperty('temperature');
        expect(normalizeChatRequest({ model: 'gpt-5.5', temperature: 0.2 })).not.toHaveProperty('temperature');
    });

    it('отвергнутая температура не роняет вызов, другие ошибки не глотаем', async () => {
        const send = vi.fn()
            .mockRejectedValueOnce(Object.assign(new Error('Unsupported value: temperature'), { status: 400 }))
            .mockResolvedValue('ответ');
        expect(await sendChatRequest(send, { model: 'gpt-6-проба', temperature: 0 })).toBe('ответ');
        expect(send.mock.calls[1][0]).not.toHaveProperty('temperature');
        // Второй раз ошибку не ловим заново — сразу без температуры.
        await sendChatRequest(send, { model: 'gpt-6-проба', temperature: 0 });
        expect(send).toHaveBeenCalledTimes(3);

        const quota = vi.fn().mockRejectedValue(Object.assign(new Error('insufficient_quota'), { status: 429 }));
        await expect(sendChatRequest(quota, { model: 'gpt-6-luna', temperature: 0 })).rejects.toThrow('insufficient_quota');
        expect(quota).toHaveBeenCalledTimes(1);
    });
});

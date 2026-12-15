import Anthropic from '@anthropic-ai/sdk';

let client: Anthropic | null = null;

export function isClaudeConfigured(): boolean {
    return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
}

/** Claude — проверяет письма Василисы (владелец 15.12.2026). Без ключа письма ждут. */
export function getClaudeClient(): Anthropic {
    if (!client) {
        if (!isClaudeConfigured()) throw new Error('ANTHROPIC_API_KEY не задан');
        client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 60_000, maxRetries: 1 });
    }
    return client;
}

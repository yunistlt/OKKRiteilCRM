// ОТВЕТСТВЕННЫЙ: АННА (Бизнес-аналитик) — Глубокий анализ сделок, поиск ЛПР и инсайтов.
import { supabase } from '@/utils/supabase';
import OpenAI from 'openai';
import { logAgentActivity } from './agent-logger';
import { buildInsightInput } from './insight-input';
import { generateEmbedding, formatExampleForEmbedding } from './embeddings';
import { ANNA_INSIGHT_PROMPT } from './prompts';
import { recordAiUsage, AiAgent } from '@/lib/ai-usage';
import { cachedAiResult } from '@/lib/ai-cache';
import { INSIGHT_RULES, INSIGHT_SOURCE } from './insight-source';
import { insightSkippedByStatus } from './insight-skip';
import { getOpenAIClient } from '@/utils/openai';
import { leadSummary, type DealControl } from '@/lib/sales-rop/focus-rules';
import { MODELS } from '@/lib/ai/models';

let _openai: OpenAI | null = null;
function getOpenAI() {
    if (!_openai) {
        if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set');
        _openai = getOpenAIClient();
    }
    return _openai;
}

// Точная модель, а не быстрая: на сравнении 13.12.2026 младшая (4o-mini) путала
// срочность по старым срокам и дописывала общие советы.
const INSIGHT_MODEL = MODELS.accurate;

export { INSIGHT_SOURCE } from './insight-source';

export interface BusinessInsights {
    lpr?: {
        name?: string;
        role?: string;
        influence?: 'decider' | 'influencer' | 'technical';
    };
    budget?: {
        amount?: string;
        status?: 'confirmed' | 'estimated' | 'negotiating';
        constraints?: string;
    };
    timeline?: {
        expected_delivery?: string;
        urgency?: 'hot' | 'normal' | 'low';
        deadlines?: string;
    };
    pain_points?: string[];
    competitors?: string[];
    technical_requirements?: string[];
    recommendations?: string[];
    dialogue_count?: number;
    dialogue_summary?: string;
    last_contact_date?: string;
    last_order_changes?: string;
    customer_profile?: {
        total_orders?: number;
        client_resume?: string;
        perspective?: string;
        cross_sell?: string[];
    };
    summary: string;
    /** Договорённости и недоработки — по ним собирается фокус (lib/sales-rop/focus-rules.ts). */
    deal_control?: DealControl;
    last_processed_event_id?: string;
    /** Чем собрана сводка; см. INSIGHT_SOURCE. */
    source?: string;
    /** По каким правилам сделана; см. INSIGHT_RULES. */
    rules?: string;
}

export interface InsightAnalysisResult {
    status: 'updated' | 'skipped_no_metrics' | 'skipped_status' | 'failed';
    insights: BusinessInsights | null;
    errorMessage?: string;
}

/**
 * Runs deep analysis on an order to extract structured business insights.
 */
/** `anyStatus` — менеджер передал заказ Василисе или Семёну: перед звонком и письмом сводка нужна и по тендеру (владелец 28.12.2026). */
export async function runInsightAnalysisDetailed(orderId: number, opts: { anyStatus?: boolean } = {}): Promise<InsightAnalysisResult> {
    // Тендеры Анна не читает — проверка здесь, в единственной двери к платной модели.
    if (!opts.anyStatus && await insightSkippedByStatus(orderId)) return { status: 'skipped_status', insights: null };

    await logAgentActivity('anna', 'working', `Изучаю детали заказа #${orderId}...`);

    try {
        // 1. Всё, что Анна видит по заказу, — из нашей базы (lib/insight-input.ts).
        //    Раньше заказ брался из выгрузки RetailCRM в order_metrics: там пусто,
        //    модель выдумывала бюджет, а заказы, заведённые в ОКК, пропускала.
        const input = await buildInsightInput(orderId);

        if (!input) {
            await logAgentActivity('anna', 'idle', 'Ожидаю данные для анализа');
            return {
                status: 'skipped_no_metrics',
                insights: null,
            };
        }

        // 2. Похожие разобранные случаи (РАГ) — для интуиции, не для фактов.
        let historicalKnowledge = "";
        try {
            const queryEmbedding = await generateEmbedding(formatExampleForEmbedding("", {
                status: input.status,
                comments: input.userPrompt.slice(0, 2000),
            }));

            const { data: matches, error: matchError } = await supabase.rpc('match_training_examples', {
                query_embedding: queryEmbedding,
                match_threshold: 0.5,
                match_count: 3
            });

            if (!matchError && matches && matches.length > 0) {
                historicalKnowledge = "ПОХОЖИЕ СИТУАЦИИ ИЗ ОПЫТА (только для интуиции, факты бери из данных заказа):\n" +
                    matches.map((m: any, i: number) => {
                        return `${i+1}. Заказ #${m.order_number}: [Статус: ${m.order_context?.target_status || m.traffic_light}]
   Обоснование: ${m.user_reasoning}`;
                    }).join('\n\n');
            }
        } catch (e) {
            console.warn('[InsightAgent] RAG retrieval failed:', e);
        }

        // 3. Промпт: правила + наши сотрудники, которых нельзя записывать в ЛПР.
        const systemPrompt = ANNA_INSIGHT_PROMPT
            .replace('{{staffNames}}', input.staffNames.join(', ') || 'список недоступен')
            .replace('{{historicalKnowledge}}', historicalKnowledge);
        const userPrompt = input.userPrompt;

        // Заказ, который никто не трогал с прошлого разбора, даёт тот же ответ модели.
        // Ключ кэша собран из промптов целиком: изменился заказ, история или промпт —
        // отпечаток другой, и разбор пойдёт заново.
        const { value: insights, cached } = await cachedAiResult<BusinessInsights | null>({
            purpose: 'insight_analysis',
            keyParts: [INSIGHT_MODEL, systemPrompt, userPrompt],
            run: async () => {
                const openai = getOpenAI();
                const completion = await openai.chat.completions.create({
                    model: INSIGHT_MODEL,
                    messages: [
                        { role: "system", content: systemPrompt },
                        { role: "user", content: userPrompt }
                    ],
                    response_format: { type: "json_object" },
                    temperature: 0.1,
                });
                await recordAiUsage({ agentId: AiAgent.ANNA, model: completion.model, usage: completion.usage, purpose: 'insight_analysis' });

                const content = completion.choices[0].message.content;
                if (!content) return null;

                return JSON.parse(content) as BusinessInsights;
            },
        });

        if (!insights) {
            return {
                status: 'failed',
                insights: null,
                errorMessage: 'Empty response from insight model',
            };
        }

        if (cached) {
            console.log(`[InsightAgent] Заказ #${orderId}: данные не менялись, разбор взят из кэша.`);
        }

        // Число заказов покупателя — счётом из базы, а не догадкой модели.
        if (input.customerOrdersCount !== null) {
            if (!insights.customer_profile) insights.customer_profile = {};
            insights.customer_profile.total_orders = input.customerOrdersCount;
        }

        // Главное — первой строкой сводки: её читают и менеджер, и Роман.
        const control = insights.deal_control ?? {};
        insights.deal_control = {
            ...control,
            unanswered_letter: control.letter_needs_reply === true ? input.unansweredLetter : null,
        };
        insights.summary = leadSummary(insights.summary, insights.deal_control);

        insights.source = INSIGHT_SOURCE;
        insights.rules = INSIGHT_RULES;

        // 4. Save to Database
        await supabase
            .from('order_metrics')
            .upsert({
                retailcrm_order_id: orderId,
                insights: insights,
                computed_at: new Date().toISOString()
            }, { onConflict: 'retailcrm_order_id' });

        // 5. Update last run in sync_state
        await supabase
            .from('sync_state')
            .upsert({
                key: 'insight_agent_last_run',
                value: new Date().toISOString(),
                updated_at: new Date().toISOString()
            }, { onConflict: 'key' });

        await logAgentActivity('anna', 'idle', 'Анализ завершен, инсайты добавлены в карточку.');

        return {
            status: 'updated',
            insights,
        };

    } catch (error: any) {
        console.error(`[InsightAgent] Error for order ${orderId}:`, error);
        await logAgentActivity('anna', 'idle', `Ошибка анализа заказа #${orderId}`);
        return {
            status: 'failed',
            insights: null,
            errorMessage: error?.message || 'Unknown insight analysis error',
        };
    }
}

export async function runInsightAnalysis(orderId: number): Promise<BusinessInsights | null> {
    const result = await runInsightAnalysisDetailed(orderId);
    return result.insights;
}

/**
 * Сравнение старых и новых моделей OpenAI на живых примерах — перед выкаткой.
 *
 *   npx tsx scripts/ai-models-compare.ts --smoke     # принимает ли API наши параметры (копейки)
 *   npx tsx scripts/ai-models-compare.ts             # всё: ~0,6 $
 *   npx tsx scripts/ai-models-compare.ts --only=email,insight --n=15 --save=C:\temp\cmp
 *
 * Зовём настоящие функции агентов, тот же запрос дважды шлём старой модели: расхождение
 * старой модели с самой собой — шум, хуже которого новая быть не должна.
 * В базу НЕ пишет: любая запись перехватывается. На экран идут только числа и номера
 * записей; тексты — лишь в папку --save, и она не может лежать внутри репозитория.
 */
import { config } from 'dotenv';
import fs from 'fs';
import path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';

config({ path: '.env.local', quiet: true });

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const N = Number(arg('n')) || 10;
const ONLY = arg('only')?.split(',');
const SAVE = arg('save') ? path.resolve(arg('save')!) : null;
if (SAVE && !path.relative(process.cwd(), SAVE).startsWith('..') && !path.isAbsolute(path.relative(process.cwd(), SAVE))) {
    throw new Error('Папка --save внутри репозитория: он публичный, данные клиентов туда нельзя');
}

// Запись в базу закрыта до загрузки модулей: чтение и поиск похожих — можно, остальное — нет.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    const dbCall = url.includes('/rest/v1/') || url.includes('/storage/v1/');
    if (dbCall && !['GET', 'HEAD'].includes(method) && !/\/rpc\/match_/.test(url)) {
        return new Response('[]', { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(input, init);
}) as typeof fetch;

type Shot = { ms: number; json: any; usage: any; error?: string };
type Pair = { id: string; fresh: Shot; old: Shot; again: Shot };

async function main() {
    const { OpenAI } = await import('openai');
    const { MODELS } = await import('../lib/ai/models');
    const { getOpenAIClient, getOpenAIBaseUrl, getOpenAIGateHeaders } = await import('../utils/openai');
    const { supabase } = await import('../utils/supabase');
    const client = getOpenAIClient();
    const send = client.chat.completions.create as any;
    // Старые модели зовём мимо приведения параметров — как их зовёт прод сегодня.
    const legacy = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, baseURL: getOpenAIBaseUrl(), defaultHeaders: getOpenAIGateHeaders() });

    const shoot = async (call: () => Promise<any>): Promise<{ shot: Shot; res?: any; err?: any }> => {
        const t = Date.now();
        try {
            const res = await call();
            let json: any = null;
            try { json = JSON.parse(res.choices[0]?.message?.content ?? ''); } catch { /* не JSON — останется null */ }
            return { res, shot: { ms: Date.now() - t, json, usage: res.usage } };
        } catch (err: any) {
            return { err, shot: { ms: Date.now() - t, json: null, usage: null, error: `${err?.status ?? ''} ${err?.message ?? err}`.slice(0, 200) } };
        }
    };

    console.log('Проверка параметров:');
    let broken = false;
    const tool = { type: 'function', function: { name: 'ping', description: 'проверка связи', parameters: { type: 'object', properties: {} } } };
    const schema = { type: 'json_schema', json_schema: { name: 'a', strict: true, schema: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } } } };
    const ask = [{ role: 'user', content: 'Верни JSON {"ok": true}' }];
    const probes: Array<[string, any]> = [
        ...[MODELS.fast, MODELS.accurate].flatMap((model) => [
            [`${model}: json_object, temperature 0, max_tokens`, { model, messages: ask, temperature: 0, max_tokens: 100, response_format: { type: 'json_object' } }],
            [`${model}: json_schema`, { model, messages: ask, temperature: 0, response_format: schema }],
        ] as Array<[string, any]>),
        [`${MODELS.fast}: инструменты`, { model: MODELS.fast, messages: ask, tools: [tool] }],
        [`${MODELS.tools}: инструменты`, { model: MODELS.tools, messages: ask, tools: [tool] }],
        ['старое имя gpt-4.1 из базы', { model: 'gpt-4.1', messages: ask, max_tokens: 100, temperature: 0.3 }],
    ];
    for (const [name, body] of probes) {
        const { shot, res } = await shoot(() => send(body));
        if (shot.error) broken = true;
        console.log(`  ${shot.error ? 'ОШИБКА' : 'ок'}  ${name} → ${res?.model ?? shot.error}`);
    }
    if (broken) process.exitCode = 1;
    if (process.argv.includes('--smoke')) return;

    let sink: Pair[] = [];
    const currentId = new AsyncLocalStorage<string>(); // примеры идут по пять сразу
    let oldModel = '';
    (client.chat.completions as any).create = async (body: any, options?: any) => {
        const [fresh, old, again] = await Promise.all([
            shoot(() => send(body, options)),
            shoot(() => legacy.chat.completions.create({ ...body, model: oldModel })),
            shoot(() => legacy.chat.completions.create({ ...body, model: oldModel })),
        ]);
        sink.push({ id: currentId.getStore() ?? '?', fresh: fresh.shot, old: old.shot, again: again.shot });
        if (fresh.err) throw fresh.err;
        return fresh.res;
    };

    const rows = async (q: any): Promise<any[]> => {
        const { data, error } = await q;
        if (error) throw new Error(error.message);
        return data ?? [];
    };
    const flat = (o: any, prefix = ''): Record<string, unknown> => Object.entries(o ?? {}).reduce((acc, [k, v]) => (
        v && typeof v === 'object' && !Array.isArray(v) ? { ...acc, ...flat(v, `${prefix}${k}.`) } : { ...acc, [prefix + k]: v }
    ), {} as Record<string, unknown>);

    const suites: Record<string, { old: string; fields: (json: any) => Record<string, unknown>; cases: () => Promise<Array<{ id: string; run: () => Promise<unknown> }>> }> = {
        email: {
            old: 'gpt-4o-mini',
            fields: (j) => ({ route: j.route, new_inquiry: j.new_inquiry === true, order_number: String(j.order_number ?? '') }),
            cases: async () => {
                const { classifyRoute, loadSecretaryPrompt } = await import('../lib/email/classify');
                const prompt = await loadSecretaryPrompt();
                const list = await rows(supabase.from('incoming_emails').select('id, subject, from_email, from_name, body_text, body_html, attachments_meta')
                    .eq('classified_by', 'ai').order('received_at', { ascending: false }).limit(N * 3));
                return list.map((e) => ({ id: String(e.id), run: () => classifyRoute({ subject: e.subject, fromEmail: e.from_email, fromName: e.from_name, bodyText: e.body_text, bodyHtml: e.body_html, attachments: e.attachments_meta } as any, prompt) }));
            },
        },
        insight: {
            old: 'gpt-4.1',
            fields: (j) => ({ urgency: j.timeline?.urgency, budget: j.budget?.status, lpr: Boolean(j.lpr?.name), has_summary: Boolean(j.summary), has_control: Boolean(j.deal_control) }),
            cases: async () => {
                const { runInsightAnalysisDetailed } = await import('../lib/insight-agent');
                const list = await rows(supabase.from('order_metrics').select('retailcrm_order_id').not('insights', 'is', null)
                    .order('computed_at', { ascending: false }).limit(N));
                return list.map((o) => ({ id: String(o.retailcrm_order_id), run: () => runInsightAnalysisDetailed(o.retailcrm_order_id) }));
            },
        },
        talk: {
            old: 'gpt-4o',
            fields: (j) => ({ human: j.human, ...Object.fromEntries(Object.entries(j.verdicts ?? {}).map(([k, v]: any) => [k, v.status])) }),
            cases: async () => {
                const { scoreTalk } = await import('../lib/training/talk-score');
                const { loadTalkSettings } = await import('../lib/training/talk');
                const { criteria } = await loadTalkSettings();
                const list = await rows(supabase.from('raw_telphin_calls').select('telphin_call_id, transcript').not('transcript', 'is', null)
                    .gte('duration_sec', 60).order('started_at', { ascending: false }).limit(N));
                return list.map((c) => ({ id: String(c.telphin_call_id), run: () => scoreTalk({ criteria, text: c.transcript, about: {}, purpose: 'сравнение моделей' }) }));
            },
        },
        enforcement: {
            old: 'gpt-4o-mini',
            fields: (j) => flat(j),
            cases: async () => {
                const { extractByAi } = await import('../lib/legal-enforcement/extract');
                const list = await rows(supabase.from('legal_enforcement_documents').select('id, raw_text').not('raw_text', 'is', null).limit(N));
                return list.map((d) => ({ id: String(d.id), run: () => extractByAi(d.raw_text) }));
            },
        },
        matters: {
            old: 'gpt-4o-mini',
            fields: (j) => flat(j),
            cases: async () => {
                const { extractMatterFieldsByAi } = await import('../lib/legal-matters/extract');
                const list = await rows(supabase.from('legal_matter_documents').select('id, raw_text').not('raw_text', 'is', null).limit(N));
                return list.map((d) => ({ id: String(d.id), run: () => extractMatterFieldsByAi(d.raw_text) }));
            },
        },
    };

    const same = (a: Record<string, unknown>, b: Record<string, unknown>) => {
        const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)]));
        return { equal: keys.filter((k) => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null)).length, total: keys.length };
    };
    for (const [name, suite] of Object.entries(suites)) {
        if (ONLY && !ONLY.includes(name)) continue;
        sink = [];
        oldModel = suite.old;
        try {
            const cases = await suite.cases();
            for (let i = 0; i < cases.length; i += 5) {
                await Promise.all(cases.slice(i, i + 5).map((c) => currentId.run(c.id, () => c.run().catch(() => null))));
            }
        } catch (e: any) {
            console.log(`\n${name}: не собрали примеры — ${e?.message}`);
            process.exitCode = 1;
            continue;
        }
        let [newEq, newAll, noiseEq, noiseAll] = [0, 0, 0, 0];
        const differ: string[] = [];
        const failed = sink.filter((p) => p.fresh.error || !p.fresh.json);
        for (const p of sink) {
            if (!p.fresh.json || !p.old.json || !p.again.json) continue;
            const old = suite.fields(p.old.json);
            const a = same(suite.fields(p.fresh.json), old);
            const b = same(suite.fields(p.again.json), old);
            newEq += a.equal; newAll += a.total; noiseEq += b.equal; noiseAll += b.total;
            if (a.equal < a.total) differ.push(p.id);
        }
        const pct = (x: number, y: number) => (y ? `${Math.round((x / y) * 100)}%` : '—');
        const mid = (list: number[]) => [...list].sort((x, y) => x - y)[Math.floor(list.length / 2)] ?? 0;
        console.log(`\n${name}: примеров ${sink.length}, сбоев новой модели ${failed.length}`);
        console.log(`  совпало со старой: ${pct(newEq, newAll)}; старая сама с собой: ${pct(noiseEq, noiseAll)}`);
        console.log(`  время ответа, мс: новая ${mid(sink.map((p) => p.fresh.ms))}, старая ${mid(sink.map((p) => p.old.ms))}`);
        const tokens = (key: 'fresh' | 'old') => sink.reduce((s, p) => s + (p[key].usage?.completion_tokens ?? 0), 0);
        console.log(`  токенов ответа: новая ${tokens('fresh')}, старая ${tokens('old')}`);
        if (failed.length) console.log(`  сбои: ${failed.map((p) => `${p.id} ${p.fresh.error ?? 'не JSON'}`).join('; ')}`);
        if (differ.length) console.log(`  разошлись: ${differ.join(', ')}`);
        if (failed.length) process.exitCode = 1;
        if (SAVE) {
            fs.mkdirSync(SAVE, { recursive: true });
            fs.writeFileSync(path.join(SAVE, `${name}.json`), JSON.stringify(sink, null, 2));
        }
    }
}

main().catch((e) => { console.error(e?.message ?? e); process.exitCode = 1; });

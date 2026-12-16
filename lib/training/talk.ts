/**
 * Урок «Разговор»: учебные звонки, допуск к плану дня и оценка настоящих разговоров.
 *
 * Учебный звонок живёт только здесь: ни телефонии, ни карточки клиента, ни
 * статистики дня он не касается. Голос ведёт сервер Василисы (`ops/voicebot/trainer.py`):
 *   1. `startTraining` — попытка и одноразовый пропуск для браузера;
 *   2. `claimTraining` — сервер голоса забирает роль клиента (в браузер она не уходит);
 *   3. `finishTraining` — сервер голоса вернул разговор, ИИ-РОП ставит оценку.
 *
 * Хранение — журнал `sales_rop_now_event`: `talk_train` — попытка, `talk_score` — оценка настоящего разговора.
 */
import { createHmac } from 'crypto';
import { supabase } from '@/utils/supabase';
import { getClientDevManagerIds, isClientDevManager } from '@/lib/client-dev-managers';
import { parseClientDevStarts } from '@/lib/sales-rop/client-dev-plan';
import { localToday } from '@/lib/sales-rop/local-day';
import { scoreTalk } from '@/lib/training/talk-score';
import {
    EV_SCORE, EV_TRAIN, average, buildClientPrompt, fixSides, gateClosed, parseCriteria, parseScenarios, parseTaskReason,
    passMark, pickClient, pickScenario,
    type Replica, type Scenario, type TalkScore, type TrainClient,
} from '@/lib/training/talk-rules';

const KEYS = [
    'client_dev_gate_enabled', 'client_dev_talk_pass', 'client_dev_talk_criteria', 'client_dev_talk_scenarios',
    'client_dev_talk_client_prompt', 'client_dev_voice_url', 'client_dev_start_dates',
];

type TalkSettings = {
    gate: boolean; criteria: string[]; scenarios: Scenario[]; pass: number; prompt: string; voiceUrl: string; starts: Map<number, string>;
};

export async function loadTalkSettings(): Promise<TalkSettings> {
    const { data, error } = await supabase.from('sales_rop_settings').select('key, value').in('key', KEYS);
    if (error) throw new Error(error.message);
    const map = new Map(((data ?? []) as any[]).map((r) => [String(r.key), String(r.value ?? '').trim()]));
    const criteria = parseCriteria(map.get('client_dev_talk_criteria'));
    return {
        gate: map.get('client_dev_gate_enabled') === 'true',
        criteria,
        scenarios: parseScenarios(map.get('client_dev_talk_scenarios')),
        pass: passMark(map.get('client_dev_talk_pass'), criteria.length),
        prompt: map.get('client_dev_talk_client_prompt') ?? '',
        voiceUrl: map.get('client_dev_voice_url') ?? '',
        starts: parseClientDevStarts(map.get('client_dev_start_dates')),
    };
}

/** Голосовой звонок подключён: есть адрес сервера, общий ключ и тексты роли. */
const voiceReady = (s: TalkSettings) =>
    Boolean(/^wss?:\/\//.test(s.voiceUrl) && process.env.STT_WORKER_TOKEN && s.criteria.length && s.scenarios.length && s.prompt);

// ——— Допуск к плану дня ———

export const PLAN_GATED = 'Сначала пройдите тренировку: урок «Разговор» в тренажёре. После неё план дня появится сразу.';

async function hasPassed(managerId: number): Promise<boolean> {
    const { data, error } = await supabase
        .from('sales_rop_now_event')
        .select('id')
        .eq('manager_id', managerId)
        .eq('kind', EV_TRAIN)
        .eq('preview', false)
        .eq('payload->>passed', 'true')
        .limit(1);
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
}

/** Закрыт ли менеджеру план дня. Не менеджеру развития — один запрос из памяти. */
export async function isPlanGated(managerId: number): Promise<boolean> {
    if (!(await isClientDevManager(managerId))) return false;
    const s = await loadTalkSettings();
    if (!s.gate || !voiceReady(s)) return false;
    return gateClosed({ enabled: true, voiceReady: true, isClientDev: true, passed: await hasPassed(managerId) });
}

type TrainPayload = {
    status: 'waiting' | 'live' | 'scoring' | 'done' | 'failed';
    scenario: number;
    title: string;
    clientKey: string;
    client: TrainClient;
    need: string;
    dialog?: Replica[];
    outcome?: string;
    seconds?: number;
    score?: TalkScore;
    pass?: number;
    passed?: boolean;
    passedAt?: string;
    error?: string;
};

type TrainRow = { id: number; managerId: number; preview: boolean; createdAt: string; p: TrainPayload };

const toRow = (r: any): TrainRow => ({
    id: Number(r.id), managerId: Number(r.manager_id), preview: Boolean(r.preview), createdAt: String(r.created_at), p: r.payload,
});
const COLS = 'id, manager_id, preview, created_at, payload';

async function loadAttempts(managerId: number, preview: boolean): Promise<TrainRow[]> {
    const { data, error } = await supabase
        .from('sales_rop_now_event').select(COLS)
        .eq('manager_id', managerId).eq('kind', EV_TRAIN).eq('preview', preview)
        .order('created_at', { ascending: true });
    if (error) throw new Error(error.message);
    return ((data ?? []) as any[]).map(toRow);
}

async function loadAttempt(id: number): Promise<TrainRow | null> {
    const { data, error } = await supabase.from('sales_rop_now_event').select(COLS).eq('id', id).eq('kind', EV_TRAIN).maybeSingle();
    if (error) throw new Error(error.message);
    return data ? toRow(data) : null;
}

async function saveAttempt(id: number, p: TrainPayload) {
    const { error } = await supabase.from('sales_rop_now_event').update({ payload: p }).eq('id', id).eq('kind', EV_TRAIN);
    if (error) throw new Error(error.message);
}

export type Admission = { managerId: number; attempts: number; best: number | null; total: number; pass: number; passedAt: string | null };

/** Для владельца: сколько попыток, лучшая оценка, когда допущен. */
export async function loadAdmissions(ids?: number[], settings?: TalkSettings): Promise<Admission[]> {
    const s = settings ?? (await loadTalkSettings());
    const managers = ids ?? Array.from(await getClientDevManagerIds());
    return Promise.all(managers.map(async (managerId) => {
        const done = (await loadAttempts(managerId, false)).filter((a) => a.p.score);
        const ok = done.find((a) => a.p.passed);
        return {
            managerId,
            attempts: done.length,
            best: done.length ? Math.max(...done.map((a) => a.p.score!.done)) : null,
            total: s.criteria.length,
            pass: s.pass,
            passedAt: ok ? ok.p.passedAt ?? ok.createdAt : null,
        };
    }));
}

// ——— Клиент для тренировки ———

type Candidate = TrainClient & { key: string };

/** Клиенты из плана менеджера, у которых в задаче есть и что брал, и что предложить. */
async function trainingClients(managerId: number): Promise<Candidate[]> {
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const { data, error } = await supabase
        .from('sales_rop_task')
        .select('id, client, client_card_id, reason_text')
        .eq('manager_id', managerId).eq('reason_code', 'development')
        .gte('plan_date', since)
        .order('plan_date', { ascending: false })
        .limit(1000);
    if (error) throw new Error(error.message);
    const out = new Map<string, Candidate>();
    for (const t of (data ?? []) as any[]) {
        const r = parseTaskReason(t.reason_text);
        const key = String(t.client_card_id ?? t.client ?? '');
        if (!key || out.has(key) || !r.bought.length || r.suggest.length < 2) continue;
        out.set(key, {
            key, taskId: Number(t.id), cardId: t.client_card_id ? Number(t.client_card_id) : null,
            company: String(t.client ?? 'Клиент'), contact: null, position: null, ...r,
        });
    }
    return Array.from(out.values());
}

async function withContact(c: Candidate): Promise<Candidate> {
    if (!c.cardId) return c;
    const { data } = await supabase
        .from('clients').select('first_name, patronymic, last_name, contact_name, signer_title').eq('id', c.cardId).maybeSingle();
    const d = data as any;
    const name = String(d?.contact_name ?? '').trim() || [d?.first_name, d?.patronymic, d?.last_name].filter(Boolean).join(' ').trim();
    return { ...c, contact: name || null };
}

// ——— Учебный звонок ———

const TICKET_SECONDS = 120;

function ticket(id: number): string {
    const body = `${id}.${Math.floor(Date.now() / 1000) + TICKET_SECONDS}`;
    return `${body}.${createHmac('sha256', String(process.env.STT_WORKER_TOKEN)).update(body).digest('hex')}`;
}

export type TrainStart =
    | { ok: true; id: number; url: string; ticket: string; client: Omit<TrainClient, 'suggest' | 'taskId'> }
    | { ok: false; reason: string };

export async function startTraining(params: { managerId: number; preview: boolean; actor: string }): Promise<TrainStart> {
    const s = await loadTalkSettings();
    if (!voiceReady(s)) return { ok: false, reason: 'Голосовой звонок с ИИ-клиентом ещё не подключён. План дня работает как обычно.' };
    const attempts = await loadAttempts(params.managerId, params.preview);
    const last = attempts[attempts.length - 1];
    const picked = pickClient(await trainingClients(params.managerId), attempts.map((a) => a.p.clientKey));
    if (!picked) return { ok: false, reason: 'В плане нет клиентов, про которых известно, что они брали и что предложить. Скажите руководителю.' };
    const client = await withContact(picked);
    // Несостоявшийся звонок (связь, микрофон) сценарий не тратит.
    const real = attempts.filter((a) => a.p.score);
    const scenario = pickScenario(s.scenarios.length, real.length, last?.p.scenario ?? null);
    const need = client.suggest[attempts.length % client.suggest.length];
    const { key, ...card } = client;
    const payload: TrainPayload = { status: 'waiting', scenario, title: s.scenarios[scenario].title, clientKey: key, client: card, need };
    const { data, error } = await supabase
        .from('sales_rop_now_event')
        .insert({
            manager_id: params.managerId, plan_date: localToday(), order_id: null, kind: EV_TRAIN,
            payload, preview: params.preview, created_by: params.actor,
        })
        .select('id').single();
    if (error) throw new Error(error.message);
    const id = Number((data as any).id);
    const { suggest: _hidden, taskId: _task, ...shown } = card;
    return { ok: true, id, url: s.voiceUrl, ticket: ticket(id), client: shown };
}

/** Сервер голоса забирает роль. Пропуск одноразовый: вторая попытка забрать — отказ. */
export async function claimTraining(id: number): Promise<{ prompt: string; opening: string } | null> {
    const a = await loadAttempt(id);
    if (!a || a.p.status !== 'waiting') return null;
    const s = await loadTalkSettings();
    const scenario = s.scenarios[a.p.scenario];
    if (!scenario) return null;
    await saveAttempt(id, { ...a.p, status: 'live' });
    return {
        prompt: buildClientPrompt(s.prompt, scenario, a.p.client, a.p.need),
        opening: 'Зазвонил телефон, ты снял трубку. Скажи сейчас только «Алло» и жди, что скажет звонящий.',
    };
}

export async function finishTraining(params: { id: number; outcome: string; seconds: number; dialog: Replica[] }): Promise<boolean> {
    const a = await loadAttempt(params.id);
    if (!a || a.p.status !== 'live') return false;
    const dialog = params.dialog.filter((x) => x.text.trim());
    const base = { ...a.p, dialog, outcome: params.outcome, seconds: Math.round(params.seconds) };
    // Две реплики менеджера — самый короткий настоящий разговор («когда перезвонить?» — «до свидания»).
    if (params.outcome === 'failed' || dialog.filter((x) => x.who === 'manager').length < 2) {
        await saveAttempt(params.id, {
            ...base, status: 'failed',
            error: params.outcome === 'failed' ? 'Связь оборвалась. Попробуйте ещё раз.' : 'Разговора не получилось: клиент вас почти не слышал. Попробуйте ещё раз.',
        });
        return true;
    }
    await saveAttempt(params.id, { ...base, status: 'scoring' });
    await scoreTraining(params.id);
    return true;
}

/** Оценка попытки. Сбой модели попытку не теряет: менеджер нажимает «Оценить ещё раз». */
export async function scoreTraining(id: number): Promise<void> {
    const a = await loadAttempt(id);
    if (!a || a.p.status === 'done' || !a.p.dialog?.length) return;
    const s = await loadTalkSettings();
    const names = { manager: 'Менеджер', client: 'Клиент' };
    try {
        const score = await scoreTalk({
            criteria: s.criteria,
            text: a.p.dialog.map((x) => `${names[x.who]}: ${x.text.trim()}`).join('\n'),
            about: {
                компания: a.p.client.company, сфера: a.p.client.sphere, брал: a.p.client.bought,
                подходящие_соседние_категории: a.p.client.suggest, история: a.p.client.history,
                учебный_сценарий: s.scenarios[a.p.scenario]?.role, скрытая_потребность: a.p.need,
            },
            purpose: `учебный звонок, менеджер ${a.managerId}`,
        });
        if (!score) throw new Error('разговора не было');
        const passed = score.done >= s.pass;
        await saveAttempt(id, { ...a.p, status: 'done', score, pass: s.pass, passed, ...(passed ? { passedAt: new Date().toISOString() } : {}) });
    } catch (e: any) {
        console.error('[тренажёр] оценка учебного звонка:', e?.message);
        await saveAttempt(id, { ...a.p, status: 'scoring', error: 'Оценка не получилась. Нажмите «Оценить ещё раз».' });
    }
}

/** Попытка глазами менеджера. Скрытую потребность и сценарий показываем только после разбора. */
export async function viewAttempt(id: number, managerId: number, preview: boolean) {
    const a = await loadAttempt(id);
    if (!a || a.managerId !== managerId || a.preview !== preview) return null;
    const done = a.p.status === 'done';
    return {
        id, status: a.p.status, error: a.p.error ?? null, company: a.p.client.company, seconds: a.p.seconds ?? 0,
        ...(done ? { title: a.p.title, need: a.p.need, dialog: a.p.dialog, score: a.p.score, pass: a.p.pass, passed: a.p.passed } : {}),
    };
}

// ——— Оценка настоящих разговоров ———

export type ScoredCall = { callId: string; startedAt: string; seconds: number; client: string; score: TalkScore };

const MIN_SECONDS = 30;
const CALL_COLS = 'telphin_call_id, started_at, duration_sec, transcript, raw_payload';

async function extensionOf(managerId: number): Promise<string | null> {
    const { data } = await supabase.from('managers').select('telphin_extension').eq('id', managerId).maybeSingle();
    return String((data as any)?.telphin_extension ?? '').trim() || null;
}

function talksQuery(ext: string) {
    return supabase
        .from('raw_telphin_calls').select(CALL_COLS)
        .eq('manager_extension', ext).eq('transcription_status', 'completed')
        .gte('duration_sec', MIN_SECONDS).eq('raw_payload->>result', 'bridged');
}

/** С кем говорили: звонок привязан к карточке клиента, а в задаче дня — что он брал и что предложить. */
async function aboutCalls(managerId: number, callIds: string[]) {
    const out = new Map<string, { client: string; about: Record<string, unknown> }>();
    if (!callIds.length) return out;
    const { data: links } = await supabase
        .from('client_call_bindings').select('call_key, client_id')
        .in('call_key', Array.from(new Set([...callIds, ...callIds.map((x) => x.toUpperCase())])));
    const clientOf = new Map(((links ?? []) as any[]).map((l) => [String(l.call_key).toUpperCase(), Number(l.client_id)]));
    const ids = Array.from(new Set(clientOf.values()));
    if (!ids.length) return out;
    const [{ data: cards }, { data: tasks }] = await Promise.all([
        supabase.from('clients').select('id, company_name, contact_name, first_name, last_name').in('id', ids),
        supabase.from('sales_rop_task').select('client_card_id, reason_text').eq('manager_id', managerId).in('client_card_id', ids)
            .order('plan_date', { ascending: false }).limit(500),
    ]);
    const cardOf = new Map(((cards ?? []) as any[]).map((c) => [Number(c.id), c]));
    const reasonOf = new Map<number, string>();
    for (const t of (tasks ?? []) as any[]) if (!reasonOf.has(Number(t.client_card_id))) reasonOf.set(Number(t.client_card_id), String(t.reason_text ?? ''));
    for (const id of callIds) {
        const cid = clientOf.get(id.toUpperCase());
        const card = cid ? cardOf.get(cid) : null;
        if (!cid || !card) continue;
        const r = parseTaskReason(reasonOf.get(cid));
        const client = card.company_name || card.contact_name || [card.first_name, card.last_name].filter(Boolean).join(' ') || 'Клиент';
        out.set(id, { client, about: { компания: client, сфера: r.sphere, брал: r.bought, подходящие_соседние_категории: r.suggest, история: r.history } });
    }
    return out;
}

async function storedScores(managerId: number, from: string, to: string): Promise<{ calls: ScoredCall[]; seen: Set<string> }> {
    const { data, error } = await supabase
        .from('sales_rop_now_event').select('payload')
        .eq('manager_id', managerId).eq('kind', EV_SCORE).eq('preview', false)
        .gte('plan_date', from).lte('plan_date', to)
        .order('id', { ascending: true });
    if (error) throw new Error(error.message);
    const by = new Map<string, any>();
    for (const r of (data ?? []) as any[]) by.set(String(r.payload?.callId), r.payload);
    return { seen: new Set(by.keys()), calls: Array.from(by.values()).filter((p) => p.score) as ScoredCall[] };
}

const mskDate = (iso: string) => new Date(new Date(iso).getTime() + 3 * 3600_000).toISOString().slice(0, 10);
const AT_ONCE = 5;

/** Оценить звонки, которых в журнале ещё нет. Один звонок оценивается один раз. */
async function scoreCalls(managerId: number, calls: any[], limit: number): Promise<{ calls: ScoredCall[]; failed: number }> {
    if (!calls.length) return { calls: [], failed: 0 };
    const days = calls.map((c) => mskDate(c.started_at)).sort();
    const known = await storedScores(managerId, days[0], days[days.length - 1]);
    const texts = fixSides(calls.map((c) => String(c.transcript ?? '')));
    const textOf = new Map(calls.map((c, i) => [String(c.telphin_call_id), texts[i]]));
    const fresh = calls.filter((c) => !known.seen.has(String(c.telphin_call_id)) && String(c.transcript ?? '').trim()).slice(0, limit);
    const about = await aboutCalls(managerId, calls.map((c) => String(c.telphin_call_id)));
    const { criteria } = await loadTalkSettings();
    const added: ScoredCall[] = [];
    let failed = 0;
    if (criteria.length) {
        for (let i = 0; i < fresh.length; i += AT_ONCE) {
            await Promise.all(fresh.slice(i, i + AT_ONCE).map(async (c) => {
                const callId = String(c.telphin_call_id);
                const who = about.get(callId);
                try {
                    const score = await scoreTalk({ criteria, text: textOf.get(callId)!, about: who?.about ?? {}, purpose: `оценка разговора, менеджер ${managerId}` });
                    const row = { callId, startedAt: String(c.started_at), seconds: Number(c.duration_sec ?? 0), client: who?.client ?? 'Клиент не определён', score };
                    const { error } = await supabase.from('sales_rop_now_event').insert({
                        manager_id: managerId, plan_date: mskDate(c.started_at), order_id: null, kind: EV_SCORE, payload: row, preview: false, created_by: null,
                    });
                    if (error) throw new Error(error.message);
                    if (score) added.push(row as ScoredCall);
                } catch (e: any) {
                    failed += 1;
                    console.error('[оценка разговоров]', callId, e?.message);
                }
            }));
        }
    }
    const wanted = new Set(calls.map((c) => String(c.telphin_call_id)));
    return {
        calls: [...known.calls, ...added].filter((x) => wanted.has(x.callId)).sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
        failed,
    };
}

/** Разговоры дня с оценками. `score: false` — только уже готовые. */
export async function scoreDay(managerId: number, date: string, opts: { score: boolean }): Promise<{ calls: ScoredCall[]; failed: number }> {
    if (!opts.score) return { calls: (await storedScores(managerId, date, date)).calls, failed: 0 };
    const ext = await extensionOf(managerId);
    if (!ext) return { calls: [], failed: 0 };
    const { data, error } = await talksQuery(ext)
        .gte('started_at', new Date(`${date}T00:00:00+03:00`).toISOString())
        .lte('started_at', new Date(`${date}T23:59:59+03:00`).toISOString())
        .order('started_at', { ascending: true }).limit(200);
    if (error) throw new Error(error.message);
    return scoreCalls(managerId, (data ?? []) as any[], 60);
}

export const dayAverage = (calls: ScoredCall[]) => average(calls.map((c) => c.score.done));

const LESSON_CALLS = 6;

/**
 * Звонки для урока. До допуска — первые разговоры с начала работы: на них и
 * видно, чему учиться. После допуска — последние.
 */
export async function lessonCalls(managerId: number): Promise<{ calls: ScoredCall[]; failed: number }> {
    const [ext, s, passed] = await Promise.all([extensionOf(managerId), loadTalkSettings(), hasPassed(managerId)]);
    if (!ext) return { calls: [], failed: 0 };
    const month = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const start = s.starts.get(managerId);
    const { data, error } = await talksQuery(ext)
        .gte('started_at', !passed && start ? new Date(`${start}T00:00:00+03:00`).toISOString() : month)
        .order('started_at', { ascending: !passed }).limit(LESSON_CALLS);
    if (error) throw new Error(error.message);
    return scoreCalls(managerId, (data ?? []) as any[], LESSON_CALLS);
}

/** Настоящая задача для подготовки перед набором. С конца списка: учебный звонок берёт клиентов с начала, и его клиента заранее не раскрываем. */
export async function prepTask(managerId: number): Promise<Candidate | null> {
    const list = await trainingClients(managerId);
    return list.length ? withContact(list[list.length - 1]) : null;
}

export async function talkState(managerId: number, preview: boolean) {
    const s = await loadTalkSettings();
    const attempts = (await loadAttempts(managerId, preview)).filter((a) => a.p.score);
    return {
        voiceReady: voiceReady(s),
        gate: s.gate,
        criteria: s.criteria,
        pass: s.pass,
        passed: attempts.some((a) => a.p.passed),
        attempts: attempts.map((a) => ({ id: a.id, at: a.createdAt, title: a.p.title, company: a.p.client.company, done: a.p.score!.done, total: a.p.score!.total, passed: Boolean(a.p.passed) })),
    };
}

'use client';

/**
 * Урок 6 «Разговор»: разбор своих звонков, подготовка перед набором, учебный
 * звонок с ИИ-клиентом. ТЗ — docs/sales-rop/CLIENT_DEV_TALK_TRAINER_TZ.md.
 *
 * Фонового опроса нет: после учебного звонка экран спрашивает оценку раз в 5 с,
 * не больше двух минут и только на открытой вкладке.
 */
import CallRecordingButton from '@/components/calls/CallRecordingButton';
import { useCallback, useEffect, useRef, useState } from 'react';
import { openMicrophone, startVoiceCall, type VoiceCall } from '@/components/training/voice-call';
import type { Verdict } from '@/lib/training/talk-rules';

export const TALK_PASSED_EVENT = 'okk-talk-passed';

type State = {
    voiceReady: boolean;
    gate: boolean;
    criteria: string[];
    pass: number;
    passed: boolean;
    attempts: Array<{ id: number; at: string; title: string; company: string; done: number; total: number; passed: boolean }>;
    admissions?: Array<{ managerId: number; name: string; attempts: number; best: number | null; total: number; passedAt: string | null }>;
};

async function api<T>(url: string, body?: unknown): Promise<T> {
    const res = await fetch(url, body === undefined
        ? { cache: 'no-store' }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Не загрузилось. Попробуйте ещё раз.');
    return data as T;
}
const API = '/api/training/talk';
const text = (e: unknown) => (e instanceof Error ? e.message : 'Не получилось. Попробуйте ещё раз.');
const when = (iso: string) => new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const MAIN = 'bg-blue-700 px-4 py-2 text-sm font-bold text-white hover:bg-blue-800 disabled:opacity-50';
const SECOND = 'border border-blue-700 bg-white px-4 py-2 text-sm font-bold text-blue-800 hover:bg-blue-50 disabled:opacity-50';

const Problem = ({ children }: { children: React.ReactNode }) => (
    <p role="alert" className="mt-3 border-l-4 border-red-600 bg-red-50 px-3 py-2 text-sm text-red-900">{children}</p>
);

export function TalkActivity({ kind, onDone }: { kind: 'talk-calls' | 'talk-prep' | 'talk-role'; onDone: () => void }) {
    if (kind === 'talk-calls') return <OwnCalls onDone={onDone} />;
    if (kind === 'talk-prep') return <Prep onDone={onDone} />;
    return <RoleCall onDone={onDone} />;
}

// ——— Часть 1. Свои звонки ———

type ReviewedCall = { callId: string; startedAt: string; seconds: number; client: string; done: number; total: number; errors: Verdict[]; recordingUrl: string | null };

function Fix({ v }: { v: Verdict }) {
    return (
        <div className="mt-2 text-sm">
            {v.said && <p className="text-gray-900">Вы сказали: «{v.said}»</p>}
            <p className="text-red-800">Что не так: {v.why}</p>
            {v.better && <p className="font-semibold text-green-800">Как сказать: «{v.better}»</p>}
        </div>
    );
}

function OwnCalls({ onDone }: { onDone: () => void }) {
    const [data, setData] = useState<{ calls: ReviewedCall[]; failed: number } | null>(null);
    const [error, setError] = useState<string | null>(null);
    const asked = useRef(false);
    const load = useCallback(() => {
        setError(null);
        setData(null);
        api<{ calls: ReviewedCall[]; failed: number }>(API, { action: 'calls' }).then(setData).catch((e) => setError(text(e)));
    }, []);
    useEffect(() => { if (!asked.current) { asked.current = true; load(); } }, [load]);

    if (error) return <><Problem>{error}</Problem><button type="button" onClick={load} className={`mt-3 ${SECOND}`}>Ещё раз</button></>;
    if (!data) return <p className="mt-4 text-sm text-gray-600">Разбираем ваши звонки. Первый раз это занимает до минуты…</p>;
    return (
        <>
            {!data.calls.length && <p className="mt-4 text-sm text-gray-800">Разобранных звонков пока нет. Переходите к подготовке.</p>}
            <ul className="mt-3 divide-y divide-gray-200 border-y border-gray-200">
                {data.calls.map((c) => (
                    <li key={c.callId} className="py-3">
                        <div className="flex items-baseline justify-between gap-3">
                            <p className="text-sm font-bold text-gray-900">{when(c.startedAt)} · {c.client}</p>
                            <p className="shrink-0 text-xs tabular-nums text-gray-600">{clock(c.seconds)} · {c.done} из {c.total}</p>
                        </div>
                        <div className="mt-1 text-sm"><CallRecordingButton url={c.recordingUrl} /></div>
                        {c.errors.length ? c.errors.map((v) => <Fix key={v.n} v={v} />) : <p className="mt-1 text-sm text-green-800">Без ошибок.</p>}
                    </li>
                ))}
            </ul>
            {data.failed > 0 && <Problem>Не разобрано звонков: {data.failed}. Откройте шаг ещё раз позже.</Problem>}
            <button type="button" onClick={onDone} className={`mt-4 ${MAIN}`}>Понятно, дальше</button>
        </>
    );
}

// ——— Часть 2. Подготовка ———

type Task = { company: string; contact: string | null; sphere: string | null; bought: string[]; suggest: string[]; history: string | null; cardId: number | null };

function Prep({ onDone }: { onDone: () => void }) {
    const [task, setTask] = useState<Task | null | undefined>(undefined);
    const [who, setWho] = useState('');
    const [categories, setCategories] = useState('');
    const [question, setQuestion] = useState('');
    const [problems, setProblems] = useState<string[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        api<{ task: Task | null }>(API, { action: 'task' }).then((d) => setTask(d.task)).catch((e) => setError(text(e)));
    }, []);

    if (error && !task) return <Problem>{error}</Problem>;
    if (task === undefined) return <p className="mt-4 text-sm text-gray-600">Берём клиента из вашего плана…</p>;
    if (task === null) {
        return (
            <>
                <p className="mt-4 text-sm text-gray-800">В вашем плане пока нет клиента, про которого известно, что он брал и что ему предложить. Этот шаг можно пропустить.</p>
                <button type="button" onClick={onDone} className={`mt-4 ${MAIN}`}>Дальше</button>
            </>
        );
    }

    const ready = problems !== null && problems.length === 0;
    const check = async () => {
        setBusy(true);
        setError(null);
        try {
            setProblems((await api<{ problems: string[] }>(API, { action: 'prep', who, categories, question })).problems);
        } catch (e) {
            setError(text(e));
        } finally {
            setBusy(false);
        }
    };
    const field = 'mt-1 w-full border border-gray-400 bg-white px-3 py-2 text-sm text-gray-900 focus:border-blue-700 focus:outline-none';
    const edit = (set: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => { set(e.target.value); setProblems(null); };

    return (
        <>
            <dl className="mt-3 border-l-4 border-blue-700 bg-blue-50 px-3 py-2 text-sm text-gray-900">
                <dt className="font-black">{task.company}{task.contact ? ` · ${task.contact}` : ''}</dt>
                {task.sphere && <dd>Чем занимается: {task.sphere}</dd>}
                <dd>Что брал: {task.bought.join(', ')}{task.history ? ` (${task.history})` : ''}</dd>
                <dd>Такие клиенты берут ещё: {task.suggest.join(', ')}</dd>
            </dl>
            <form className="mt-3 space-y-3" onSubmit={(e) => { e.preventDefault(); void check(); }}>
                <label className="block text-sm font-semibold text-gray-900">Кому звоните: имя или должность
                    <input value={who} onChange={edit(setWho)} maxLength={300} className={field} />
                </label>
                <label className="block text-sm font-semibold text-gray-900">Две категории, которые предложите
                    <input value={categories} onChange={edit(setCategories)} maxLength={500} className={field} />
                </label>
                <label className="block text-sm font-semibold text-gray-900">Ваш первый вопрос клиенту
                    <input value={question} onChange={edit(setQuestion)} maxLength={500} className={field} />
                </label>
                {problems?.map((p) => <Problem key={p}>{p}</Problem>)}
                {error && <Problem>{error}</Problem>}
                {ready
                    ? <div className="flex items-center gap-3"><p className="text-sm font-semibold text-green-800">✓ Готовы звонить. Так же готовьтесь к каждому клиенту.</p><button type="button" onClick={onDone} className={MAIN}>Дальше</button></div>
                    : <button type="submit" disabled={busy} className={MAIN}>{busy ? 'Проверяем…' : 'Проверить'}</button>}
            </form>
        </>
    );
}

// ——— Часть 3. Учебный звонок ———

type Started = { id: number; url: string; ticket: string; client: { company: string; contact: string | null; sphere: string | null; bought: string[]; history: string | null } };
type Attempt = {
    id: number; status: 'waiting' | 'live' | 'scoring' | 'done' | 'failed'; error: string | null; company: string; seconds: number;
    title?: string; need?: string; pass?: number; passed?: boolean;
    dialog?: Array<{ who: 'manager' | 'client'; text: string }>;
    score?: { total: number; done: number; items: Verdict[] };
};

const POLL_MS = 5000;
const POLL_MAX = 24;

function RoleCall({ onDone }: { onDone: () => void }) {
    const [state, setState] = useState<State | null>(null);
    const [phase, setPhase] = useState<'idle' | 'dialing' | 'talk' | 'scoring' | 'result'>('idle');
    const [client, setClient] = useState<Started['client'] | null>(null);
    const [attempt, setAttempt] = useState<Attempt | null>(null);
    const [attemptId, setAttemptId] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [seconds, setSeconds] = useState(0);
    const call = useRef<VoiceCall | null>(null);

    const loadState = useCallback(() => {
        api<State>(API).then(setState).catch((e) => setError(text(e)));
    }, []);
    useEffect(() => { loadState(); }, [loadState]);
    // Ушёл со страницы или закрыл урок — трубка кладётся.
    useEffect(() => () => call.current?.hangUp(), []);

    useEffect(() => {
        if (phase !== 'talk') return;
        const t0 = Date.now();
        const timer = setInterval(() => setSeconds((Date.now() - t0) / 1000), 1000);
        return () => clearInterval(timer);
    }, [phase]);

    const take = useCallback((a: Attempt) => {
        if (a.status === 'done' || a.status === 'failed' || a.error) {
            setAttempt(a);
            setPhase('result');
            if (a.passed) window.dispatchEvent(new Event(TALK_PASSED_EVENT));
            loadState();
            return true;
        }
        return false;
    }, [loadState]);

    useEffect(() => {
        if (phase !== 'scoring' || !attemptId) return;
        let asks = 0;
        const timer = setInterval(() => {
            if (document.hidden) return;
            asks += 1;
            if (asks > POLL_MAX) {
                clearInterval(timer);
                setError('Оценка задерживается. Попытка сохранена: откройте урок через пару минут.');
                setPhase('idle');
                return;
            }
            api<Attempt>(`${API}/${attemptId}`).then((a) => { if (take(a)) clearInterval(timer); }).catch(() => {});
        }, POLL_MS);
        return () => clearInterval(timer);
    }, [phase, attemptId, take]);

    const dial = async () => {
        setError(null);
        setAttempt(null);
        setSeconds(0);
        setPhase('dialing');
        try {
            const mic = await openMicrophone();
            let started: Started;
            try {
                started = await api<Started>(API, { action: 'start' });
            } catch (e) {
                mic.getTracks().forEach((t) => t.stop());
                throw e;
            }
            setClient(started.client);
            setAttemptId(started.id);
            call.current = await startVoiceCall({
                url: started.url,
                ticket: started.ticket,
                mic,
                onAnswer: () => setPhase('talk'),
                onEnd: (problem) => {
                    call.current = null;
                    if (problem) { setError(problem); setPhase('idle'); } else setPhase('scoring');
                },
            });
        } catch (e) {
            setError(text(e));
            setPhase('idle');
        }
    };

    const rescore = async () => {
        if (!attemptId) return;
        setError(null);
        setPhase('scoring');
        try { take(await api<Attempt>(`${API}/${attemptId}`, {})); } catch (e) { setError(text(e)); setPhase('result'); }
    };

    if (!state) return error ? <Problem>{error}</Problem> : <p className="mt-4 text-sm text-gray-600">Загружаем…</p>;

    if (!state.voiceReady) {
        return (
            <>
                <p className="mt-4 border-l-4 border-amber-500 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                    Учебный звонок ещё не подключён. План дня работает как обычно.
                </p>
                <button type="button" onClick={onDone} className={`mt-4 ${MAIN}`}>Дальше</button>
            </>
        );
    }

    const busy = phase === 'dialing' || phase === 'talk' || phase === 'scoring';
    return (
        <>
            {phase === 'idle' && (
                <details className="mt-3 text-sm text-gray-800">
                    <summary className="cursor-pointer font-semibold text-blue-800">По чему оцениваем: нужно {state.pass} из {state.criteria.length}</summary>
                    <ol className="mt-2 list-decimal space-y-1 pl-5">{state.criteria.map((c) => <li key={c}>{c}</li>)}</ol>
                </details>
            )}

            {client && busy && (
                <div className="mt-3 border-l-4 border-blue-700 bg-blue-50 px-3 py-2 text-sm text-gray-900">
                    <p className="font-black">{client.company}{client.contact ? ` · ${client.contact}` : ''}</p>
                    {client.sphere && <p>Чем занимается: {client.sphere}</p>}
                    <p>Что брал: {client.bought.join(', ')}{client.history ? ` (${client.history})` : ''}</p>
                </div>
            )}

            {phase === 'dialing' && <p className="mt-4 text-sm font-semibold text-gray-900" role="status">Набираем… Сейчас клиент снимет трубку.</p>}
            {phase === 'talk' && (
                <div className="mt-4 flex items-center gap-4">
                    <p className="text-2xl font-black tabular-nums text-gray-900" role="status">{clock(seconds)}</p>
                    <button type="button" onClick={() => call.current?.hangUp()} className="bg-red-700 px-5 py-2 text-sm font-bold text-white hover:bg-red-800">Положить трубку</button>
                </div>
            )}
            {phase === 'scoring' && <p className="mt-4 text-sm font-semibold text-gray-900" role="status">Разговор окончен. ИИ-РОП разбирает его, это до минуты…</p>}
            {error && <Problem>{error}</Problem>}

            {phase === 'result' && attempt && (attempt.score
                ? <Result a={attempt} />
                : <Problem>{attempt.error ?? 'Оценки нет. Попробуйте ещё раз.'}</Problem>)}

            {!busy && (
                <div className="mt-4 flex flex-wrap items-center gap-3">
                    {phase === 'result' && attempt?.status === 'scoring' && <button type="button" onClick={rescore} className={MAIN}>Оценить ещё раз</button>}
                    {(state.passed || attempt?.passed) && <button type="button" onClick={onDone} className={MAIN}>Дальше</button>}
                    <button type="button" onClick={dial} className={state.passed || attempt?.passed ? SECOND : MAIN}>
                        {state.attempts.length || attempt ? 'Позвонить ещё раз' : 'Позвонить учебному клиенту'}
                    </button>
                </div>
            )}

            {!busy && state.attempts.length > 0 && (
                <div className="mt-4 border-t border-gray-200 pt-3 text-sm text-gray-800">
                    <p className="font-semibold">Ваши попытки</p>
                    <ul className="mt-1 space-y-0.5">
                        {state.attempts.slice(-5).reverse().map((a) => (
                            <li key={a.id}>{when(a.at)} · {a.title} · {a.done} из {a.total}{a.passed ? ' · пройдено' : ''}</li>
                        ))}
                    </ul>
                </div>
            )}
        </>
    );
}

function Result({ a }: { a: Attempt }) {
    const score = a.score!;
    return (
        <div className="mt-4">
            <p className={`text-lg font-black ${a.passed ? 'text-green-800' : 'text-red-800'}`}>
                {a.passed ? 'Пройдено' : 'Пока не пройдено'}: {score.done} из {score.total}
            </p>
            <p className="text-sm text-gray-700">Сценарий: {a.title}. Клиенту на самом деле было нужно: {a.need}. Нужный балл: {a.pass}.</p>
            <ul className="mt-2 divide-y divide-gray-200 border-y border-gray-200">
                {score.items.map((v) => (
                    <li key={v.n} className="py-2">
                        <p className="text-sm font-bold text-gray-900">
                            <span className={v.status === 'fail' ? 'text-red-800' : 'text-green-800'}>{v.status === 'fail' ? '✗' : '✓'}</span> {v.criterion}
                        </p>
                        {v.status === 'fail'
                            ? <Fix v={v} />
                            : <p className="text-sm text-gray-600">{v.status === 'na' ? `Засчитано: ${v.why}` : v.why}</p>}
                    </li>
                ))}
            </ul>
            <details className="mt-2 text-sm text-gray-800">
                <summary className="cursor-pointer font-semibold text-blue-800">Весь разговор ({clock(a.seconds)})</summary>
                <div className="mt-2 space-y-1">
                    {(a.dialog ?? []).map((x, i) => <p key={i}><b>{x.who === 'manager' ? 'Вы' : 'Клиент'}:</b> {x.text}</p>)}
                </div>
            </details>
        </div>
    );
}

// ——— Владельцу: кто допущен ———

export function AdmissionList() {
    const [state, setState] = useState<State | null>(null);
    useEffect(() => { api<State>(API).then(setState).catch(() => {}); }, []);
    if (!state?.admissions?.length) return null;
    return (
        <div className="border-t border-gray-200 px-5 py-3 text-sm text-gray-800">
            <p className="font-bold text-gray-900">Допуск к плану дня</p>
            {state.admissions.map((x) => (
                <p key={x.managerId} className="mt-0.5">
                    {x.name}: попыток {x.attempts}{x.best !== null ? `, лучшая оценка ${x.best} из ${x.total}` : ''} — {x.passedAt ? `допущен ${when(x.passedAt)}` : 'ещё не допущен'}
                </p>
            ))}
            {!state.voiceReady && <p className="mt-1 text-amber-800">Учебный звонок не подключён — допуск не действует, план выдаётся как раньше.</p>}
            {state.voiceReady && !state.gate && <p className="mt-1 text-amber-800">Допуск выключен в настройках ИИ-РОПа.</p>}
        </div>
    );
}

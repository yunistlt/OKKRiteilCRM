'use client';

/**
 * Грейды отдела глазами менеджера.
 *
 *  GradeBoardTable — «Моя зарплата»: у кого какой грейд сейчас, почему, и как
 *                    идёт гонка месяца (место → грейд со следующего месяца).
 *  GradeRaceCard   — «Мой день»: рейтинг за грейд по текущему месяцу и
 *                    выполнение плана по дням (динамика месяца).
 *
 * Данные — lib/salary/grade-board.ts. Ничего не считает сам, только показывает.
 */

import { useEffect, useState } from 'react';
import type { GradeBoard, GradeMetricValue } from '@/lib/salary/grade-board';

const kText = (k: number | null) => (k == null ? '' : `×${k.toLocaleString('ru-RU')}`);

/** «план 135% · ОКК 67 · …». Недопущенному первый показатель (допуск) уже назван в тексте — не повторяем. */
const metricsLine = (ms: GradeMetricValue[], skipGate: boolean) =>
    (skipGate ? ms.slice(1) : ms).map((m) => `${m.short} ${m.text}`).join(' · ');

function GradeBadge({ level, k, muted }: { level: number | null; k: number | null; muted?: boolean }) {
    if (level == null) return <span className="text-xs text-gray-400">не назначен</span>;
    const tone = muted
        ? 'border-gray-300 text-gray-500'
        : level === 1
            ? 'border-emerald-600 bg-emerald-50 text-emerald-700'
            : level === 2
                ? 'border-blue-600 bg-blue-50 text-blue-700'
                : 'border-gray-400 text-gray-700';
    return (
        <span className={`inline-flex items-center gap-1 whitespace-nowrap border px-1.5 py-0.5 text-xs font-bold tabular-nums ${tone}`}>
            Грейд {level}
            {k != null && <span className="font-semibold opacity-80">{kText(k)}</span>}
        </span>
    );
}

/** Стрелка «сейчас → по итогам месяца». Меньший номер грейда — лучше. */
function Trend({ from, to }: { from: number | null; to: number }) {
    if (from == null || from === to) return <span className="text-gray-400">→</span>;
    return to < from
        ? <span className="font-bold text-emerald-600" title="грейд вырастет">↑</span>
        : <span className="font-bold text-red-600" title="грейд упадёт">↓</span>;
}

// ── «Моя зарплата» ─────────────────────────────────────────────────────────────

export function GradeBoardTable({ board, isOpen }: { board: GradeBoard; isOpen: boolean }) {
    const hasRace = board.rows.some((r) => r.race);
    return (
        <div className="space-y-2">
            <div className="border bg-muted/30 p-3 text-xs text-muted-foreground">
                <b className="text-foreground">Как присваивается:</b> {board.rule}{' '}
                Грейд за месяц действует со следующего месяца и умножает переменную часть ЗП
                {board.tiers.length > 0 && <> ({board.tiers.map((t) => `грейд ${t.level} ${kText(t.k)}`).join(', ')})</>}.
            </div>
            {board.staleNote && (
                <div className="border border-amber-500 bg-amber-50 p-2 text-xs text-amber-800">{board.staleNote}</div>
            )}
            <div className="overflow-x-auto border">
                <table className="w-full text-sm">
                    <thead className="bg-muted/50 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                        <tr>
                            <th className="p-2">Менеджер</th>
                            <th className="p-2">Грейд сейчас</th>
                            <th className="p-2">Почему</th>
                            {hasRace && <th className="p-2">{isOpen ? 'Гонка месяца сейчас' : 'Итог месяца'}</th>}
                            {hasRace && <th className="p-2 whitespace-nowrap">С {board.nextMonthGen}</th>}
                        </tr>
                    </thead>
                    <tbody>
                        {board.rows.map((r) => (
                            <tr key={r.managerId} className={`border-t align-top ${r.isMe ? 'bg-blue-50/60' : ''}`}>
                                <td className="p-2 font-semibold whitespace-nowrap">
                                    {r.name}
                                    {r.isMe && <span className="ml-1 text-[11px] font-normal text-blue-700">(вы)</span>}
                                </td>
                                <td className="p-2"><GradeBadge level={r.current.level} k={r.current.k} /></td>
                                <td className="p-2 text-xs">
                                    <div>{r.current.why}</div>
                                    {r.current.metrics.length > 0 && (
                                        <div className="mt-0.5 text-muted-foreground">
                                            {metricsLine(r.current.metrics, r.current.gatePassed === false)}
                                        </div>
                                    )}
                                </td>
                                {hasRace && (
                                    <td className="p-2 text-xs">
                                        {r.race ? (
                                            <>
                                                <div className={r.race.place != null ? 'font-semibold text-emerald-700' : 'text-muted-foreground'}>
                                                    {r.race.place != null ? `${r.race.place}-е место` : `не допущен — план ${Math.round(r.race.gatePct).toLocaleString('ru-RU')}% из ${board.gateThreshold?.toLocaleString('ru-RU') ?? '—'}%`}
                                                </div>
                                                <div className="mt-0.5 text-muted-foreground">
                                                    {metricsLine(r.race.metrics, r.race.place == null)}
                                                </div>
                                            </>
                                        ) : '—'}
                                    </td>
                                )}
                                {hasRace && (
                                    <td className="p-2 whitespace-nowrap">
                                        {r.race ? (
                                            <span className="inline-flex items-center gap-1">
                                                <Trend from={r.current.level} to={r.race.projectedLevel} />
                                                <GradeBadge level={r.race.projectedLevel} k={r.race.projectedK} muted={isOpen} />
                                            </span>
                                        ) : '—'}
                                    </td>
                                )}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {hasRace && isOpen && (
                <div className="text-[11px] text-muted-foreground">
                    «Гонка» — по данным месяца на сейчас; окончательно место решится по итогам месяца.
                </div>
            )}
        </div>
    );
}

// ── «Мой день» ─────────────────────────────────────────────────────────────────

/** Линия выполнения плана по дням с отметкой допуска (обычно 100%). */
function PlanSparkline({ series, days, gate, good }: { series: { day: number; pct: number }[]; days: number; gate: number | null; good: boolean }) {
    const W = 84;
    const H = 28;
    if (series.length === 0) return <span className="text-[10px] text-gray-400">нет плана</span>;
    const maxPct = Math.max(gate ?? 100, ...series.map((p) => p.pct), 1);
    const x = (d: number) => ((d - 1) / Math.max(1, days - 1)) * W;
    const y = (p: number) => H - (p / maxPct) * (H - 2) - 1;
    const pts = series.map((p) => `${x(p.day).toFixed(1)},${y(p.pct).toFixed(1)}`).join(' ');
    const last = series[series.length - 1];
    return (
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block" aria-label={`план по дням, сейчас ${Math.round(last.pct)}%`}>
            {gate != null && (
                <line x1={0} x2={W} y1={y(gate)} y2={y(gate)} stroke="currentColor" className="text-gray-400" strokeDasharray="3 3" strokeWidth={1} />
            )}
            <polyline points={pts} fill="none" stroke="currentColor" strokeWidth={1.75} className={good ? 'text-emerald-600' : 'text-amber-500'} />
            <circle cx={x(last.day)} cy={y(last.pct)} r={2.5} fill="currentColor" className={good ? 'text-emerald-600' : 'text-amber-500'} />
        </svg>
    );
}

export function GradeRaceCard() {
    const [board, setBoard] = useState<GradeBoard | null>(null);
    const [state, setState] = useState<'loading' | 'ready' | 'hidden'>('loading');

    // Один запрос при открытии экрана, без опроса (ЗАКОН о нагрузке).
    useEffect(() => {
        let alive = true;
        fetch('/api/salary/grade-board')
            .then(async (res) => {
                const json = await res.json().catch(() => ({}));
                if (!alive) return;
                if (!res.ok || !json.board) { setState('hidden'); return; }
                setBoard(json.board);
                setState('ready');
            })
            .catch(() => alive && setState('hidden'));
        return () => { alive = false; };
    }, []);

    if (state === 'hidden') return null;
    if (state === 'loading' || !board) {
        return (
            <section className="border border-gray-200 bg-white p-3">
                <h3 className="text-sm font-bold text-gray-900">Рейтинг за грейд</h3>
                <p className="mt-1 text-xs text-gray-500">Считаем места…</p>
            </section>
        );
    }

    const hasRace = board.rows.some((r) => r.race);
    const me = board.rows.find((r) => r.isMe);

    return (
        <section className="border border-gray-200 bg-white p-3">
            <div className="mb-2 flex items-baseline justify-between gap-2">
                <h3 className="text-sm font-bold text-gray-900">Рейтинг за грейд · {board.monthLabel.split(' ')[0]}</h3>
                <a href="/salary/my" className="text-[11px] text-blue-700 hover:underline">подробнее</a>
            </div>

            {me && (
                <p className="mb-2 text-xs text-gray-600">
                    Ваш грейд сейчас: <GradeBadge level={me.current.level} k={me.current.k} />{' '}
                    <span className="text-gray-500">— {me.current.why}</span>
                </p>
            )}
            {board.staleNote && <p className="mb-2 text-[11px] text-amber-700">{board.staleNote}</p>}

            <ol className="divide-y divide-gray-100">
                {board.rows.map((r) => (
                    <li key={r.managerId} className={`grid grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-2 py-1.5 ${r.isMe ? 'bg-blue-50/70' : ''}`}>
                        <span className={`text-center text-xs font-bold tabular-nums ${r.race?.place === 1 ? 'text-emerald-700' : 'text-gray-500'}`}>
                            {r.race?.place != null ? `${r.race.place}` : '—'}
                        </span>
                        <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-gray-900" title={r.name}>
                                {r.name}{r.isMe && <span className="ml-1 text-[11px] font-normal text-blue-700">вы</span>}
                            </p>
                            <p className="truncate text-[11px] text-gray-500" title={r.race?.metrics.map((m) => `${m.label}: ${m.text}`).join('\n')}>
                                {r.race
                                    ? metricsLine(r.race.metrics, false)
                                    : r.current.why}
                            </p>
                        </div>
                        {r.race ? (
                            <div className="flex items-center gap-2">
                                <PlanSparkline series={r.race.series} days={board.daysInMonth} gate={board.gateThreshold} good={r.race.gatePassed} />
                                <span className="inline-flex items-center gap-1 text-xs tabular-nums" title={`Сейчас грейд ${r.current.level ?? '—'}, по итогам месяца будет ${r.race.projectedLevel}`}>
                                    <span className="text-gray-500">{r.current.level ?? '—'}</span>
                                    <Trend from={r.current.level} to={r.race.projectedLevel} />
                                    <b className="text-gray-900">{r.race.projectedLevel}</b>
                                </span>
                            </div>
                        ) : (
                            <GradeBadge level={r.current.level} k={r.current.k} />
                        )}
                    </li>
                ))}
            </ol>

            {hasRace && (
                <p className="mt-2 text-[11px] text-gray-500">
                    Место — по данным месяца на сегодня. Линия — выполнение плана по дням, пунктир — допуск {board.gateThreshold?.toLocaleString('ru-RU')}%.
                    Цифры справа: грейд сейчас → с {board.nextMonthGen}.
                </p>
            )}
            {!hasRace && <p className="mt-2 text-[11px] text-gray-500">{board.rule}</p>}
        </section>
    );
}

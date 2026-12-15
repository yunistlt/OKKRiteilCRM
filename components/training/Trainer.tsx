'use client';

/**
 * Тренажёр ОКК (решение владельца 13.12.2026, по образцу тренажёра ЦехУспеха):
 * задание → подсветка места синей рамкой → остальной экран заперт → зачёт.
 *
 * Учим на боевом ОКК, отдельной учебной базы нет. Поэтому:
 * - кнопки, которые сохраняют данные или звонят клиенту, урок только
 *   показывает: поверх них стоит прозрачная заслонка (`lock`);
 * - прогресс — в localStorage по пользователю, своих таблиц нет;
 * - сетевых запросов движок не делает: раз в 300 мс он только ищет
 *   подсвечиваемое место на странице, и только пока урок открыт.
 *
 * Уроки — данными в `lib/training/courses.ts`.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { TalkActivity, AdmissionList } from '@/components/training/TalkSteps';
import { useAuth } from '@/components/auth/AuthProvider';
import { ALL_COURSES, courseForRole } from '@/lib/training/courses';
import type { TrainCourse, TrainStep } from '@/lib/training/types';
import type { AppRole } from '@/lib/auth';

export const TRAINER_OPEN_EVENT = 'okk-trainer-open';

type Progress = {
    done: Record<string, { at: string; misses: number }>;
    /** Начатый урок: продолжить с того же шага после обновления страницы. */
    current: { course: string; lesson: number; step: number; misses: number } | null;
    /** Курс уже предлагали при входе — второй раз сам не открываем. */
    offered: boolean;
};

const EMPTY: Progress = { done: {}, current: null, offered: false };
const TICK_MS = 300;
const MISSING_AFTER_MS = 5000;
const Z = 10000;

function storageKey(userId: string) {
    return `okk-trainer:${userId}`;
}

function readProgress(userId: string): Progress {
    try {
        const raw = localStorage.getItem(storageKey(userId));
        if (!raw) return EMPTY;
        const parsed = JSON.parse(raw) as Partial<Progress>;
        return { done: parsed.done ?? {}, current: parsed.current ?? null, offered: Boolean(parsed.offered) };
    } catch {
        return EMPTY;
    }
}

function writeProgress(userId: string, p: Progress) {
    try { localStorage.setItem(storageKey(userId), JSON.stringify(p)); } catch { /* приватный режим */ }
}

function lessonKey(course: TrainCourse, lessonIdx: number) {
    return `${course.id}:${course.lessons[lessonIdx]?.id}`;
}

function stepPath(step: TrainStep, role: AppRole): string | null {
    if (!step.path) return null;
    return typeof step.path === 'function' ? step.path(role) : step.path;
}

function onStepPage(step: TrainStep, pathname: string, role: AppRole) {
    if (step.pathMatch) return step.pathMatch.test(pathname);
    const path = stepPath(step, role);
    if (!path) return true;
    const [base, query] = path.split('?');
    if (pathname !== base) return false;
    // Параметры пути должны быть в адресе (значение любое): ?as=pick и ?as=139 — оба «на месте».
    if (!query || typeof window === 'undefined') return true;
    const current = new URLSearchParams(window.location.search);
    return Array.from(new URLSearchParams(query).keys()).every((k) => current.has(k));
}

/** Рамка не шире экрана: высокая колонка или меню иначе уходят за край. */
function clipToViewport(box: DOMRect): Rect | null {
    const top = Math.max(0, box.top);
    const left = Math.max(0, box.left);
    const bottom = Math.min(window.innerHeight, box.bottom);
    const right = Math.min(window.innerWidth, box.right);
    if (bottom - top < 4 || right - left < 4) return null;
    return { top, left, width: right - left, height: bottom - top };
}

function inViewport(box: DOMRect) {
    return box.top >= 0 && box.left >= 0 && box.bottom <= window.innerHeight && box.right <= window.innerWidth;
}

/** Курсы, доступные человеку: свой по роли; владельцу — все, чтобы проверить. */
export function useTrainerCourses(): TrainCourse[] {
    const { user } = useAuth();
    return useMemo(() => {
        if (!user) return [];
        if (user.role === 'admin') return ALL_COURSES;
        const own = courseForRole(user.role);
        return own ? [own] : [];
    }, [user]);
}

/** Кнопка «Тренажёр» в шапке. Нет курса для роли — кнопки нет. */
export function TrainerButton() {
    const courses = useTrainerCourses();
    if (!courses.length) return null;
    return (
        <button
            type="button"
            onClick={() => window.dispatchEvent(new Event(TRAINER_OPEN_EVENT))}
            title="Обучение работе в ОКК"
            className="flex h-9 md:h-6 items-center gap-1.5 px-3 text-xs font-black uppercase tracking-widest text-gray-600 hover:bg-gray-100"
        >
            🎓 Тренажёр
        </button>
    );
}

type Rect = { top: number; left: number; width: number; height: number };

export default function Trainer() {
    const { user } = useAuth();
    const courses = useTrainerCourses();
    const router = useRouter();
    const pathname = usePathname();

    const [progress, setProgress] = useState<Progress>(EMPTY);
    const [menuOpen, setMenuOpen] = useState(false);
    const [courseId, setCourseId] = useState<string | null>(null);
    const [run, setRun] = useState<{ course: string; lesson: number; step: number; misses: number } | null>(null);
    const [rect, setRect] = useState<Rect | null>(null);
    const [missing, setMissing] = useState(false);
    const [passed, setPassed] = useState(false);
    const [hint, setHint] = useState<string | null>(null);
    const stepStarted = useRef(0);
    const lastScroll = useRef(0);
    const lastHint = useRef(0);
    const goToRef = useRef<(next: { course: string; lesson: number; step: number; misses: number } | null) => void>(() => {});

    const userId = user?.id ?? null;
    const role = (user?.role ?? 'manager') as AppRole;
    const course = courses.find((c) => c.id === (run?.course ?? courseId)) ?? courses[0] ?? null;
    const rawLesson = run && course ? course.lessons[run.lesson] : null;
    // Шаги не для этой роли выпадают (выбор менеджера — только у руководителя).
    const lesson = useMemo(
        () => (rawLesson ? { ...rawLesson, steps: rawLesson.steps.filter((s) => !s.roles || s.roles.includes(role)) } : null),
        [rawLesson, role],
    );
    const step = run && lesson ? lesson.steps[run.step] ?? null : null;

    const save = useCallback((next: Progress) => {
        setProgress(next);
        if (userId) writeProgress(userId, next);
    }, [userId]);

    // Прогресс человека; начатый урок продолжается после обновления страницы.
    useEffect(() => {
        if (!userId || !courses.length) return;
        const p = readProgress(userId);
        setProgress(p);
        if (p.current && courses.some((c) => c.id === p.current?.course)) {
            setRun(p.current);
        } else if (!p.offered && courses.length === 1 && user?.role !== 'admin') {
            // При первом входе нового сотрудника курс запускается сам, с первого
            // урока (владелец 13.12.2026). Один раз: дальше — кнопкой «Тренажёр».
            const first = { course: courses[0].id, lesson: 0, step: 0, misses: 0 };
            const next = { ...p, offered: true, current: first };
            writeProgress(userId, next);
            setProgress(next);
            setRun(first);
        }
    }, [userId, courses, user?.role]);

    useEffect(() => {
        // С «Моего дня» урок открывается сразу: событие называет его id.
        const open = (e: Event) => {
            const id = (e as CustomEvent<{ lesson?: string } | null>).detail?.lesson;
            for (const c of id ? courses : []) {
                const lesson = c.lessons.findIndex((l) => l.id === id);
                if (lesson >= 0) { setMenuOpen(false); goToRef.current({ course: c.id, lesson, step: 0, misses: 0 }); return; }
            }
            setRun(null);
            setMenuOpen(true);
        };
        window.addEventListener(TRAINER_OPEN_EVENT, open);
        return () => window.removeEventListener(TRAINER_OPEN_EVENT, open);
    }, [courses]);

    const goTo = useCallback((next: { course: string; lesson: number; step: number; misses: number } | null) => {
        setRun(next);
        setRect(null);
        setMissing(false);
        setPassed(false);
        setHint(null);
        lastScroll.current = 0;
        stepStarted.current = Date.now();
        save({ ...progress, current: next });
    }, [progress, save]);
    goToRef.current = goTo;

    const startLesson = (c: TrainCourse, idx: number) => {
        setMenuOpen(false);
        goTo({ course: c.id, lesson: idx, step: 0, misses: 0 });
    };

    const finishLesson = useCallback(() => {
        if (!run || !course) return;
        const done = { ...progress.done, [lessonKey(course, run.lesson)]: { at: new Date().toISOString(), misses: run.misses } };
        const next = { ...progress, done, current: null };
        setRun(null);
        save(next);
        setMenuOpen(true);
    }, [run, course, progress, save]);

    const advance = useCallback(() => {
        if (!run || !lesson) return;
        if (run.step + 1 >= lesson.steps.length) finishLesson();
        else goTo({ ...run, step: run.step + 1 });
    }, [run, lesson, finishLesson, goTo]);

    const back = () => {
        if (run && run.step > 0) goTo({ ...run, step: run.step - 1 });
    };

    const quit = () => {
        setRun(null);
        save({ ...progress, current: null });
    };

    // Нужный экран открываем сами: человек не ищет, куда идти.
    useEffect(() => {
        if (!step || onStepPage(step, pathname, role)) return;
        const path = stepPath(step, role);
        if (path) router.push(path);
    }, [step, pathname, router, role]);

    // Подсвечиваемое место ищем, пока открыт шаг: страница грузится не сразу.
    useEffect(() => {
        if (!step) return;
        const tick = () => {
            if (step.waitFor && step.waitFor()) { setPassed(true); return; }
            if (!step.target || !onStepPage(step, window.location.pathname, role)) { setRect(null); return; }
            const el = document.querySelector(step.target) as HTMLElement | null;
            const box = el?.getBoundingClientRect();
            if (!el || !box || (box.width === 0 && box.height === 0)) {
                setRect(null);
                if (Date.now() - stepStarted.current > MISSING_AFTER_MS) setMissing(true);
                return;
            }
            setMissing(false);
            // Цель не видна целиком — докручиваем, но не чаще раза в секунду:
            // меню и страница перерисовываются и сбрасывают прокрутку.
            if (!inViewport(box) && Date.now() - lastScroll.current > 1000) {
                lastScroll.current = Date.now();
                el.scrollIntoView({ block: box.height > window.innerHeight ? 'start' : 'nearest', inline: 'nearest' });
            }
            const clip = clipToViewport(el.getBoundingClientRect());
            setRect((prev) => (prev && clip && prev.top === clip.top && prev.left === clip.left && prev.width === clip.width && prev.height === clip.height
                ? prev
                : clip));
        };
        tick();
        const timer = setInterval(tick, TICK_MS);
        window.addEventListener('resize', tick);
        window.addEventListener('scroll', tick, true);
        return () => {
            clearInterval(timer);
            window.removeEventListener('resize', tick);
            window.removeEventListener('scroll', tick, true);
        };
    }, [step, role]);

    // Зачёт по клику в подсвеченное место. Клик не перехватываем — он делает своё дело.
    useEffect(() => {
        if (!step || step.await !== 'click' || !step.target) return;
        const onClick = (e: MouseEvent) => {
            const el = step.target ? document.querySelector(step.target) : null;
            if (el && e.target instanceof Node && el.contains(e.target)) setPassed(true);
        };
        document.addEventListener('click', onClick, true);
        return () => document.removeEventListener('click', onClick, true);
    }, [step]);

    useEffect(() => {
        if (!passed) return;
        const t = setTimeout(advance, 400);
        return () => clearTimeout(t);
    }, [passed, advance]);

    const miss = () => {
        const now = Date.now();
        if (now - lastHint.current < 1500) return;
        lastHint.current = now;
        if (run) setRun({ ...run, misses: run.misses + 1 });
        setHint(step?.lock ? 'Это место только смотрим. Нажмите «Понятно» в окне урока.' : 'Нажмите на место в синей рамке.');
    };

    if (!userId || !courses.length) return null;

    if (menuOpen && course) {
        return (
            <div className="fixed inset-0 flex items-center justify-center bg-slate-900/50 p-4" style={{ zIndex: Z }}>
                <div className="w-full max-w-xl border border-gray-300 bg-white shadow-2xl">
                    <div className="flex items-start justify-between gap-3 border-b border-gray-200 px-5 py-4">
                        <div>
                            <h2 className="text-lg font-black text-gray-900">🎓 Тренажёр</h2>
                            <p className="mt-0.5 text-sm text-gray-600">{course.title}: уроки по шагам на ваших настоящих экранах.</p>
                        </div>
                        <button type="button" onClick={() => setMenuOpen(false)} className="px-2 text-2xl leading-none text-gray-500 hover:text-gray-900" aria-label="Закрыть">×</button>
                    </div>
                    {courses.length > 1 && (
                        <div className="flex flex-wrap gap-2 border-b border-gray-200 px-5 py-3 text-sm">
                            {courses.map((c) => (
                                <button key={c.id} type="button" onClick={() => setCourseId(c.id)} className={`border px-3 py-1 font-semibold ${c.id === course.id ? 'border-blue-700 bg-blue-50 text-blue-900' : 'border-gray-300 text-gray-700 hover:border-blue-600'}`}>
                                    {c.title}
                                </button>
                            ))}
                        </div>
                    )}
                    <ol className="divide-y divide-gray-100">
                        {course.lessons.map((l, i) => {
                            const done = progress.done[lessonKey(course, i)];
                            return (
                                <li key={l.id} className="flex items-center justify-between gap-3 px-5 py-3">
                                    <div className="min-w-0">
                                        <p className="text-sm font-bold text-gray-900">{done ? '✓ ' : ''}{l.title}</p>
                                        <p className="text-xs text-gray-600">{l.about} · ~{l.mins} мин</p>
                                    </div>
                                    <button type="button" onClick={() => startLesson(course, i)} className={`shrink-0 px-4 py-1.5 text-sm font-bold ${done ? 'border border-blue-700 bg-white text-blue-800 hover:bg-blue-50' : 'bg-blue-700 text-white hover:bg-blue-800'}`}>
                                        {done ? 'Повторить' : 'Начать'}
                                    </button>
                                </li>
                            );
                        })}
                    </ol>
                    {user?.role === 'admin' && course.lessons.some((l) => l.id === 'talk') && <AdmissionList />}
                    <p className="border-t border-gray-200 px-5 py-3 text-xs text-gray-600">
                        Открыть уроки снова — кнопка «🎓 Тренажёр» в шапке.
                    </p>
                </div>
            </div>
        );
    }

    if (!run || !lesson || !step) return null;

    // Занятие — своё окно по центру: в нём разбор, поля и учебный звонок.
    if (step.activity) {
        return (
            <div className="fixed inset-0 flex items-center justify-center bg-slate-900/50 p-4" style={{ zIndex: Z }}>
                <div className="flex max-h-[calc(100vh-32px)] w-full max-w-2xl flex-col border border-gray-300 bg-white shadow-2xl">
                    <div className="flex items-center justify-between gap-2 border-b border-gray-200 bg-gray-50 px-4 py-2 text-xs text-gray-600">
                        <span className="truncate font-semibold">{lesson.title}</span>
                        <span className="shrink-0 tabular-nums">Шаг {run.step + 1} из {lesson.steps.length}</span>
                    </div>
                    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
                        <p className="text-base font-black text-gray-900">{step.title}</p>
                        <p className="mt-1 whitespace-pre-line text-sm text-gray-800">{step.text}</p>
                        <TalkActivity key={step.activity} kind={step.activity} onDone={advance} />
                    </div>
                    <div className="flex items-center gap-4 border-t border-gray-200 px-4 py-2">
                        <button type="button" onClick={quit} className="text-sm text-gray-600 hover:underline">Выйти</button>
                        {run.step > 0 && <button type="button" onClick={back} className="text-sm text-blue-700 hover:underline">Назад</button>}
                    </div>
                </div>
            </div>
        );
    }

    const hasTarget = Boolean(step.target) && Boolean(rect) && !missing;
    const needsAction = Boolean(step.await || step.waitFor);
    const canSkip = needsAction && missing;
    const pad = 6;
    const ring = rect ? (() => {
        const top = Math.max(2, rect.top - pad);
        const left = Math.max(2, rect.left - pad);
        const bottom = Math.min(window.innerHeight - 2, rect.top + rect.height + pad);
        const right = Math.min(window.innerWidth - 2, rect.left + rect.width + pad);
        return { top, left, width: right - left, height: bottom - top };
    })() : null;

    // Окно урока — там, где оно не закрывает подсвеченное место.
    const panelW = 380;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let panelStyle: CSSProperties = { right: 16, bottom: 16 };
    if (ring) {
        const coversBottomRight = ring.left + ring.width > vw - panelW - 32 && ring.top + ring.height > vh - 300;
        if (coversBottomRight) panelStyle = ring.left > panelW + 32 ? { left: 16, bottom: 16 } : { right: 16, top: 72 };
    } else if (!step.target || missing) {
        panelStyle = { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' };
    }

    const shade = 'rgba(15, 23, 42, 0.45)';
    const blockers = !step.free && (
        hasTarget && ring ? (
            <>
                <div onClick={miss} className="fixed" style={{ zIndex: Z, background: shade, left: 0, top: 0, width: '100%', height: Math.max(0, ring.top) }} />
                <div onClick={miss} className="fixed" style={{ zIndex: Z, background: shade, left: 0, top: ring.top + ring.height, width: '100%', bottom: 0 }} />
                <div onClick={miss} className="fixed" style={{ zIndex: Z, background: shade, left: 0, top: ring.top, width: Math.max(0, ring.left), height: ring.height }} />
                <div onClick={miss} className="fixed" style={{ zIndex: Z, background: shade, left: ring.left + ring.width, top: ring.top, right: 0, height: ring.height }} />
                {step.lock && <div onClick={miss} className="fixed" style={{ zIndex: Z, left: ring.left, top: ring.top, width: ring.width, height: ring.height }} />}
            </>
        ) : (
            <div onClick={miss} className="fixed inset-0" style={{ zIndex: Z, background: shade }} />
        )
    );

    return (
        <>
            {blockers}
            {hasTarget && ring && (
                <div
                    className="pointer-events-none fixed border-[3px] border-blue-600"
                    style={{ zIndex: Z + 1, top: ring.top, left: ring.left, width: ring.width, height: ring.height, boxShadow: '0 0 0 4px rgba(37, 99, 235, 0.25)' }}
                />
            )}
            <div className="fixed w-[380px] max-w-[calc(100vw-32px)] border border-gray-300 bg-white shadow-2xl" style={{ zIndex: Z + 2, ...panelStyle }}>
                <div className="flex items-center justify-between gap-2 border-b border-gray-200 bg-gray-50 px-4 py-2 text-xs text-gray-600">
                    <span className="truncate font-semibold">{lesson.title}</span>
                    <span className="shrink-0 tabular-nums">Шаг {run.step + 1} из {lesson.steps.length}</span>
                </div>
                <div className="px-4 py-3">
                    <p className="text-base font-black text-gray-900">{step.title}</p>
                    <p className="mt-1 whitespace-pre-line text-sm text-gray-800">{step.text}</p>
                    {missing && step.missing && (
                        <p className="mt-2 border-l-4 border-amber-500 bg-amber-50 px-2 py-1 text-sm text-amber-900">{step.missing}</p>
                    )}
                    {step.task && !missing && (
                        <p className="mt-2 border-l-4 border-blue-700 bg-blue-50 px-2 py-1 text-sm font-semibold text-blue-950">
                            {passed ? '✓ Готово' : step.task}
                        </p>
                    )}
                    {hint && !passed && <p className="mt-2 text-sm font-semibold text-red-700">{hint}</p>}
                </div>
                <div className="flex items-center gap-2 border-t border-gray-200 px-4 py-2">
                    <button type="button" onClick={quit} className="text-sm text-gray-600 hover:underline">Выйти</button>
                    {run.step > 0 && (
                        <button type="button" onClick={back} className="ml-auto text-sm text-blue-700 hover:underline">Назад</button>
                    )}
                    {(!needsAction || canSkip) && (
                        <button type="button" onClick={advance} className={`${run.step > 0 ? '' : 'ml-auto'} bg-blue-700 px-4 py-1.5 text-sm font-bold text-white hover:bg-blue-800`}>
                            {run.step + 1 >= lesson.steps.length ? 'Завершить урок' : canSkip ? 'Дальше' : 'Понятно'}
                        </button>
                    )}
                </div>
            </div>
        </>
    );
}

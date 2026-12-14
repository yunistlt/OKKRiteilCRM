'use client';

/**
 * Окно «Что нового в сборке» (решение владельца 14.12.2026).
 *
 * Записи вшиты в страницу при сборке (next.config.js → NEXT_PUBLIC_RELEASE_NOTES),
 * поэтому окно не делает запросов к серверу. Новая сборка приезжает к
 * человеку при перезагрузке страницы — тогда он и видит, что в ней нового.
 * Что уже показано, помним в браузере: закрыл — больше не всплывает.
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
    parseEmbeddedReleaseNotes,
    pickUnseenReleaseNotes,
    RELEASE_NOTE_KIND_LABEL,
    type ReleaseNote,
} from '@/lib/release-notes';

const NOTES = parseEmbeddedReleaseNotes(process.env.NEXT_PUBLIC_RELEASE_NOTES);
const BUILD_SHA = process.env.NEXT_PUBLIC_BUILD_SHA || '';
const SEEN_KEY = 'okk-whats-new-seen';

function readSeen(): string[] | null {
    try {
        const raw = window.localStorage.getItem(SEEN_KEY);
        if (raw === null) return null;
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list.map(String) : [];
    } catch {
        return [];
    }
}

function formatDay(date: string): string {
    const [y, m, d] = date.split('-');
    return `${d}.${m}.${y}`;
}

export default function WhatsNewModal() {
    const [notes, setNotes] = useState<ReleaseNote[]>([]);

    useEffect(() => {
        setNotes(pickUnseenReleaseNotes(NOTES, readSeen()));
    }, []);

    if (notes.length === 0) return null;

    const close = () => {
        try {
            window.localStorage.setItem(SEEN_KEY, JSON.stringify(NOTES.map((note) => note.id)));
        } catch {
            // Браузер не даёт писать — окно просто покажется ещё раз.
        }
        setNotes([]);
    };

    const days = Array.from(new Set(notes.map((note) => note.date)));

    return (
        <div
            className="fixed inset-0 z-[200] flex items-center justify-center p-4"
            style={{ background: 'rgba(7, 12, 24, 0.8)' }}
            onClick={close}
            role="dialog"
            aria-modal="true"
            aria-labelledby="whats-new-title"
        >
            <div
                className="relative flex max-h-[80vh] w-full max-w-xl flex-col border border-gray-300 bg-white"
                onClick={(event) => event.stopPropagation()}
            >
                <div className="flex items-start justify-between border-b border-gray-200 px-5 py-4">
                    <div>
                        <h2 id="whats-new-title" className="text-lg font-semibold text-gray-900">Что нового в сборке</h2>
                        {BUILD_SHA ? <p className="mt-0.5 font-mono text-xs text-gray-500">сборка {BUILD_SHA}</p> : null}
                    </div>
                    <button
                        type="button"
                        onClick={close}
                        aria-label="Закрыть"
                        className="text-xl leading-none text-gray-400 hover:text-gray-900"
                    >
                        ✕
                    </button>
                </div>

                <div className="overflow-y-auto px-5 py-4">
                    {days.map((day) => {
                        const items = notes.filter((note) => note.date === day).flatMap((note) => note.items);
                        return (
                            <div key={day} className="mb-4 last:mb-0">
                                {days.length > 1 ? <p className="mb-2 text-xs font-semibold uppercase text-gray-500">Выкатка {formatDay(day)}</p> : null}
                                {(['new', 'fix'] as const).map((kind) => {
                                    const group = items.filter((item) => item.kind === kind);
                                    if (group.length === 0) return null;
                                    return (
                                        <div key={kind} className="mb-3 last:mb-0">
                                            <p className={`mb-1 text-sm font-semibold ${kind === 'new' ? 'text-blue-700' : 'text-green-700'}`}>
                                                {RELEASE_NOTE_KIND_LABEL[kind]}
                                            </p>
                                            <ul className="space-y-1.5">
                                                {group.map((item, index) => (
                                                    <li key={index} className="text-sm leading-snug text-gray-800">
                                                        — {item.text}
                                                        {item.help ? (
                                                            <>
                                                                {' '}
                                                                <Link href={`/help/${item.help}`} onClick={close} className="text-blue-700 underline hover:text-blue-900">
                                                                    Инструкция
                                                                </Link>
                                                            </>
                                                        ) : null}
                                                    </li>
                                                ))}
                                            </ul>
                                        </div>
                                    );
                                })}
                            </div>
                        );
                    })}
                </div>

                <div className="flex items-center justify-between border-t border-gray-200 px-5 py-3">
                    <Link href="/help" onClick={close} className="text-sm text-blue-700 hover:underline">Все инструкции</Link>
                    <button
                        type="button"
                        onClick={close}
                        className="bg-blue-700 px-4 py-1.5 text-sm font-semibold text-white hover:bg-blue-800"
                    >
                        Понятно
                    </button>
                </div>
            </div>
        </div>
    );
}

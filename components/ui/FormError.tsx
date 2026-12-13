'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { humanError } from '@/lib/ui/human-error';

/**
 * Ошибка формы — одна на весь сервис: окно посередине экрана, крупно и красным.
 *
 * Требование владельца 11.12.2026: «надо ошибки делать крупно и красным,
 * чтобы было сразу видно… во всех формах ошибки должны быть так же…
 * показывать посередине экрана, а не внизу мелким шрифтом».
 * Мелкую серую строку отказа («нет ИНН в карточке») люди не замечали.
 *
 * Ставится на место прежней строки: {error && <FormError>{error}</FormError>}.
 * «Понятно», Escape или клик мимо окна прячут его; новая ошибка покажется снова.
 * className принимается ради старых мест и ни на что не влияет: окно всегда по центру.
 */
export function FormError({ children, hideKey }: {
    children: ReactNode;
    className?: string;
    /** По чему понять, что ошибка та же, если внутри не строка (кнопки, ссылки). */
    hideKey?: string | null;
}) {
    const text = hideKey ?? (typeof children === 'string' ? children : null);
    const [hiddenFor, setHiddenFor] = useState<ReactNode | undefined>(undefined);
    const [mounted, setMounted] = useState(false);
    const empty = children === null || children === undefined || children === false || children === '';
    // Одна и та же строка после закрытия не всплывает; другая — всплывает.
    const hidden = text !== null ? hiddenFor === text : hiddenFor === children;

    useEffect(() => setMounted(true), []);
    useEffect(() => {
        if (empty || hidden) return;
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setHiddenFor(text ?? children); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [empty, hidden, text, children]);
    // Ошибку поправили и она ушла — следующую такую же снова показываем.
    useEffect(() => { if (empty) setHiddenFor(undefined); }, [empty]);

    if (empty || hidden || !mounted) return null;
    const close = () => setHiddenFor(text ?? children);

    return createPortal(
        <div
            className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/40 p-4"
            // Окно живёт в портале, но события React всплывают по дереву
            // компонентов: без этого клик или Enter здесь долетали бы до формы
            // под окном (закрыть карточку, сохранить ещё раз).
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) close(); }}
        >
            <div role="alertdialog" aria-modal="true" className="w-full max-w-xl border-4 border-red-600 bg-white p-6 shadow-2xl">
                <div className="mb-3 text-2xl font-bold text-red-700">⚠ Ошибка</div>
                {typeof children === 'string' ? (() => {
                    // Технический текст («Failed to fetch») переводим на человеческий
                    // (владелец 13.12.2026); исходный — мелко, для разбора.
                    const h = humanError(children);
                    return (
                        <>
                            <div className="whitespace-pre-line text-lg font-semibold leading-snug text-red-700">{h.text}</div>
                            {h.detail && <div className="mt-2 text-xs text-gray-600">Для разбора: {h.detail}</div>}
                        </>
                    );
                })() : (
                    <div className="whitespace-pre-line text-lg font-semibold leading-snug text-red-700">{children}</div>
                )}
                <div className="mt-5 flex justify-end">
                    <button
                        autoFocus
                        onClick={close}
                        className="bg-red-600 px-5 py-2 text-base font-semibold text-white hover:bg-red-700"
                    >
                        Понятно
                    </button>
                </div>
            </div>
        </div>,
        document.body,
    );
}

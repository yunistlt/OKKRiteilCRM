'use client';

/**
 * Замок на план дня: пока текущий заказ не отработан, перейти в другой заказ
 * из панели «План на день» нельзя (решение владельца 10.12.2026).
 *
 * Экран «Что делать сейчас» ставит замок на номер текущего заказа, панель
 * плана его читает. Ушёл с экрана — замок снят.
 */
import { useEffect, useState } from 'react';

let lockedOrder: string | null = null;
const listeners = new Set<() => void>();

export function setNowLock(orderNumber: string | null) {
    lockedOrder = orderNumber;
    listeners.forEach((fn) => fn());
}

/** Номер заказа, в который сейчас можно перейти; null — замка нет. */
export function useNowLock(): string | null {
    const [value, setValue] = useState(lockedOrder);
    useEffect(() => {
        const fn = () => setValue(lockedOrder);
        listeners.add(fn);
        fn();
        return () => { listeners.delete(fn); };
    }, []);
    return value;
}

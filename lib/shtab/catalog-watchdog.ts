/**
 * Когда сообщать владельцу, что каталог сайта лежит.
 *
 * '' — работает, 'fail' — не ответил один раз, 'alerted' — владельцу уже сказали.
 * Сообщаем со второго сбоя подряд: разовая заминка сети — не авария.
 */
export type CatalogState = '' | 'fail' | 'alerted';

export function nextCatalogState(state: CatalogState, ok: boolean): { state: CatalogState; action: 'none' | 'alert' | 'recovered' } {
    if (ok) return { state: '', action: state === 'alerted' ? 'recovered' : 'none' };
    if (state === '') return { state: 'fail', action: 'none' };
    return { state: 'alerted', action: state === 'fail' ? 'alert' : 'none' };
}

/**
 * Поиск по мере набора: на экран попадает ответ только на ПОСЛЕДНИЙ запрос.
 *
 * Евгения Матвеева 15.12.2026, заказ 900951: набрала «шсо 4 33», а увидела
 * «какие угодно шкафы». Сервер нашёл верно, но ответ на начало ввода («шсо»)
 * пришёл на секунду позже и затёр правильный список. Таких затираний в логе
 * прокси набралось 67 за две недели.
 *
 * Новый запрос отменяет прежний, а опоздавший ответ отбрасывается.
 */
export function createLatestRequest() {
    let current: AbortController | null = null;

    return {
        /** Выполнить запрос. `null` — ответ устарел, показывать его нельзя. */
        async run<T>(job: (signal: AbortSignal) => Promise<T>): Promise<{ value: T } | null> {
            current?.abort();
            const mine = new AbortController();
            current = mine;
            try {
                const value = await job(mine.signal);
                return current === mine ? { value } : null;
            } catch (error) {
                if (current !== mine) return null;
                throw error;
            }
        },
        /** Строку очистили или товар выбран: ответ, который ещё в пути, не нужен. */
        cancel() {
            current?.abort();
            current = null;
        },
    };
}

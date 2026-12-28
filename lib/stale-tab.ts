/**
 * Старая вкладка после выкатки (владелец 25.12.2026).
 *
 * Вкладку «Моего дня» держат открытой сутками. 25.12 у одного менеджера утром
 * работал вчерашний код: кнопок передачи заказов на плане дня не было, а
 * свежая версия загрузилась уже после «Ознакомилась». Теперь сервер вместе с
 * днём называет свою сборку, и страница на другой сборке обновляет себя.
 *
 * Обновляем только на непрочитанном плане дня: там человек ещё ничего не
 * делает. Посреди работы с заказом страницу не трогаем — пропал бы набранный
 * текст. Отдельных запросов нет: номер сборки едет в ответе «Моего дня».
 */

/** Сборка, в которую вшит этот код: в браузере — страницы, на сервере — его самого. */
export const BUILD_SHA = process.env.NEXT_PUBLIC_BUILD_SHA || '';

const TRIED_KEY = 'okk-stale-tab-reloaded';

export function shouldReloadStaleTab(p: {
    pageBuild: string;
    serverBuild: unknown;
    /** false — план дня ещё не прочитан. */
    planRead: unknown;
    /** Человек уже отметил заказы или набирает текст. */
    hasDraft: boolean;
    /** Для какой сборки вкладка уже обновлялась: второй раз — это петля. */
    triedBuild: string | null;
}): boolean {
    if (!p.pageBuild || typeof p.serverBuild !== 'string' || !p.serverBuild) return false;
    if (p.serverBuild === p.pageBuild) return false;
    if (p.planRead !== false || p.hasDraft) return false;
    return p.triedBuild !== p.serverBuild;
}

/** Обновляет страницу, если она от другой сборки. true — перезагрузка началась. */
export function reloadIfStale(day: { build?: unknown; planRead?: unknown }, picked: boolean): boolean {
    try {
        const hasText = Array.from(document.querySelectorAll('textarea')).some((t) => t.value.trim() !== '');
        const stale = shouldReloadStaleTab({
            pageBuild: BUILD_SHA,
            serverBuild: day.build,
            planRead: day.planRead,
            hasDraft: picked || hasText,
            triedBuild: window.sessionStorage.getItem(TRIED_KEY),
        });
        if (!stale) return false;
        // Не записалось — не обновляем: без отметки страница могла бы крутиться по кругу.
        window.sessionStorage.setItem(TRIED_KEY, String(day.build));
        window.location.reload();
        return true;
    } catch {
        return false;
    }
}

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth';
import { getDefaultPathForRole, isReadOnlyRole, isReadOnlyWriteAllowed } from '@/lib/rbac';
import { canAccessPathServer } from '@/lib/rbac-server';
import { gateRedirectTarget } from '@/lib/read-gate/guard';

function applyNoStoreHeaders(response: NextResponse) {
    response.headers.set('Cache-Control', 'private, no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    response.headers.set('Pragma', 'no-cache');
    response.headers.set('Expires', '0');
    response.headers.set('Surrogate-Control', 'no-store');
    return response;
}

/**
 * Адрес, по которому человек к нам пришёл.
 *
 * На Vercel `request.url` — настоящий внешний адрес. В своей сборке
 * (standalone, переезд на Timeweb 23.10.2026) Next подставляет туда
 * `localhost:3000`, и редирект на вход уводил браузер на localhost, то есть
 * в никуда. Поэтому адрес берём из заголовков, которые ставит nginx, и только
 * если их нет — из `request.url`.
 */
function publicUrl(request: NextRequest, path: string) {
    const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    if (!host) return new URL(path, request.url);
    const proto = request.headers.get('x-forwarded-proto') ?? 'https';
    return new URL(path, `${proto}://${host}`);
}

export async function middleware(request: NextRequest) {
    const { pathname } = request.nextUrl;

    const isPublicRoute =
        pathname === '/login' ||
        pathname === '/forgot-password' ||
        pathname === '/reset-password' ||
        pathname.startsWith('/invite') ||
        pathname.startsWith('/api/auth') ||
        pathname.startsWith('/api/cron') ||
        // Служебный доступ консультанта ЦехУспеха: сессии у внешней системы нет,
        // поэтому маршрут закрыт не сессией, а токеном в самом обработчике.
        pathname.startsWith('/api/duty') ||
        // Связь с ЦехУспехом: сессии у завода нет и учётки мы им не заводим, поэтому оба маршрута
        // закрыты не сессией, а в самих обработчиках — страница просмотра заказа проверяет подпись
        // ссылки и её срок, а проверка номера заказа требует ключ X-Api-Key.
        pathname.startsWith('/api/external/tseh/') ||
        // Коннектор Claude: сессии у него нет, маршрут закрыт личным ключом
        // сотрудника (X-Api-Key) в самом обработчике и работает только на чтение.
        pathname.startsWith('/mcp/') ||
        pathname === '/api/payments/tochka' ||
        pathname.startsWith('/api/sync') ||
        pathname.startsWith('/api/matching') ||
        pathname.startsWith('/api/monitoring') ||
        pathname.startsWith('/api/stt') ||
        pathname.startsWith('/api/telphin') ||
        // События телефонии: Телфин шлёт их своим сервером, сессии у него нет.
        // Маршрут закрыт не сессией, а ключом TELPHIN_WEBHOOK_SECRET в самом
        // обработчике (решение владельца 05.10.2026 — нужно оповещение во
        // время звонка, а не по его записи).
        pathname.startsWith('/api/calls/webhooks') ||
        pathname.startsWith('/api/widget') ||
        // Уставные документы компании для клиента: раньше это была ссылка на
        // чужой Яндекс.Диск, теперь своя страница. Входа не требует —
        // публикуем только то, что помечено публичным в карточке юрлица
        // (требование владельца 08.10.2026).
        pathname.startsWith('/docs/') ||
        // Каталог продукции: постоянная ссылка из письма клиенту.
        pathname === '/katalog' ||
        pathname.startsWith('/api/public/') ||
        // Файлы приложения-установки: браузер обновляет воркер фоновым запросом,
        // и если тот упирается в редирект на вход, воркер остаётся старым
        // навсегда — интерфейс после выкатки не обновлялся, пока человек не
        // чистил кеш руками (инцидент 01.10.2026).
        pathname === '/messenger-sw.js' ||
        pathname === '/manifest.webmanifest';
    const isAuthRoute = pathname === '/login';
    const isProtectedRoute = !isPublicRoute;

    if (isProtectedRoute) {
        const session = await getSession(request);

        if (!session?.user) {
            if (pathname.startsWith('/api')) {
                return applyNoStoreHeaders(NextResponse.json({ error: 'Неавторизован' }, { status: 401 }));
            }
            return applyNoStoreHeaders(NextResponse.redirect(publicUrl(request, '/login')));
        }

        /**
         * Роль «только просмотр»: смотреть можно всё, что ей открыто, менять —
         * ничего. Проверяем здесь, а не в обработчиках: иначе первый же новый
         * маршрут окажется незакрытым (решение владельца 05.10.2026).
         */
        if (isReadOnlyRole(session.user.role) && !['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !isReadOnlyWriteAllowed(pathname)) {
            return applyNoStoreHeaders(NextResponse.json(
                { error: 'У вашей роли доступ только на просмотр — изменения закрыты' },
                { status: 403 },
            ));
        }

        /**
         * Шлюз чтения: пока разбор не прочитан, любой маршрут ведёт на документ.
         * Проверка идёт ПОСЛЕ авторизации и только для страниц — API нужен самой
         * странице документа, чтобы отчитаться о времени и подтвердить прочтение.
         */
        const gateTarget = await gateRedirectTarget(request, session);
        if (gateTarget) {
            return applyNoStoreHeaders(NextResponse.redirect(publicUrl(request, gateTarget)));
        }

        if (!(await canAccessPathServer(session.user.role, pathname))) {
            if (pathname.startsWith('/api')) {
                return applyNoStoreHeaders(NextResponse.json({ error: 'Доступ запрещен' }, { status: 403 }));
            }

            const fallbackPath = getDefaultPathForRole(session.user.role);
            // Если домашняя страница роли закрыта для неё же, редирект туда уводит
            // браузер в бесконечный круг (ERR_TOO_MANY_REDIRECTS). В этом случае
            // возвращаем на вход, а не гоняем по кругу.
            if (fallbackPath === pathname || !(await canAccessPathServer(session.user.role, fallbackPath))) {
                return applyNoStoreHeaders(NextResponse.redirect(publicUrl(request, '/login?error=no-access')));
            }

            return applyNoStoreHeaders(NextResponse.redirect(publicUrl(request, fallbackPath)));
        }

        return applyNoStoreHeaders(NextResponse.next());
    }

    if (isAuthRoute) {
        const session = await getSession(request);
        if (session?.user) {
            const fallbackPath = getDefaultPathForRole(session.user.role);
            // Не отправляем вошедшего туда, откуда его развернёт проверка прав,
            // иначе /login и домашняя страница начнут перекидывать друг на друга.
            if (await canAccessPathServer(session.user.role, fallbackPath)) {
                return applyNoStoreHeaders(NextResponse.redirect(publicUrl(request, fallbackPath)));
            }

            return applyNoStoreHeaders(NextResponse.next());
        }

        return applyNoStoreHeaders(NextResponse.next());
    }

    return NextResponse.next();
}

export const config = {
    matcher: ['/((?!_next/static|_next/image|favicon-v2\\.png|favicon\\.ico|images|.*\\.svg).*)'],
};

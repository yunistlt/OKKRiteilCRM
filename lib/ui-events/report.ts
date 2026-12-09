/**
 * Сводки журнала действий для экрана «Где спотыкаются» (/settings/ui-events).
 *
 * Каждая цифра раскладывается до строк ui_events: везде считаем события за
 * период (occurred_at), по желанию — одного человека (user_id).
 */
import postgres from 'postgres';

let pool: postgres.Sql | null = null;

function db(): postgres.Sql {
    if (pool) return pool;
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url) throw new Error('Нет строки подключения к базе (DATABASE_URL)');
    pool = postgres(url, { max: 2, idle_timeout: 20, connect_timeout: 10, prepare: false, onnotice: () => {} });
    return pool;
}

/** Строк в каждом списке: дальше хвост из единичных случаев. */
const LIST_LIMIT = 200;

export const UI_REPORT_PERIODS = [1, 7, 30, 90] as const;
export type UiReportPeriod = (typeof UI_REPORT_PERIODS)[number];

export type UiReportFilter = { days: UiReportPeriod; userId: string | null };

export type UiReport = {
    summary: {
        events: number; people: number; sessions: number; pageViews: number;
        rageClicks: number; deadClicks: number; formAbandons: number; errors: number;
    };
    screens: Array<{
        path: string; views: number; people: number; medianSec: number | null;
        clicksPerView: number | null; rage: number; dead: number; abandons: number; errors: number;
    }>;
    rage: Array<{ path: string; target: string | null; count: number; people: number; lastAt: string }>;
    dead: Array<{ path: string; target: string | null; count: number; people: number; pointerShare: number; lastAt: string }>;
    abandons: Array<{ path: string; target: string | null; count: number; people: number; lastAt: string }>;
    errors: Array<{ path: string; event: string; target: string | null; status: number | null; count: number; people: number; lastAt: string }>;
    buttons: Array<{ path: string; target: string | null; count: number; people: number }>;
    people: Array<{
        userId: string; name: string; role: string | null; sessions: number; activeMin: number;
        clicks: number; rage: number; dead: number; abandons: number; errors: number; lastAt: string;
    }>;
    users: Array<{ userId: string; name: string }>;
};

const n = (v: unknown) => Number(v ?? 0);

/** Отбор событий — один на все запросы, чтобы цифры в разных блоках сходились. */
function where(sql: postgres.Sql, f: UiReportFilter) {
    const since = new Date(Date.now() - f.days * 24 * 60 * 60 * 1000);
    return f.userId
        ? sql`e.occurred_at >= ${since} and e.user_id = ${f.userId}`
        : sql`e.occurred_at >= ${since}`;
}

/** Имя человека из карточки пользователя; нет карточки — почта или логин. */
const NAME_SQL = `coalesce(nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), ''), u.username, u.email, e.user_id)`;

/** Одинаковые жалобы «экран + элемент» за период. */
async function topByTarget(sql: postgres.Sql, f: UiReportFilter, event: string) {
    return sql`
        select e.path, e.target, count(*)::int as count, count(distinct e.user_id)::int as people,
               max(e.occurred_at) as last_at,
               avg(case when (e.details->>'pointer')::boolean then 1 else 0 end) as pointer_share
        from ui_events e
        where ${where(sql, f)} and e.event = ${event}
        group by e.path, e.target
        order by count(*) desc, max(e.occurred_at) desc
        limit ${LIST_LIMIT}`;
}

export async function buildUiReport(f: UiReportFilter): Promise<UiReport> {
    const sql = db();

    const [summaryRows, screenRows, rageRows, deadRows, abandonRows, errorRows, buttonRows, peopleRows, userRows] = await Promise.all([
        sql`
            select count(*)::int as events,
                   count(distinct e.user_id)::int as people,
                   count(distinct e.session_id)::int as sessions,
                   count(*) filter (where e.event = 'page_view')::int as page_views,
                   count(*) filter (where e.event = 'rage_click')::int as rage,
                   count(*) filter (where e.event = 'dead_click')::int as dead,
                   count(*) filter (where e.event = 'form_abandon')::int as abandons,
                   count(*) filter (where e.event in ('error', 'api_error'))::int as errors
            from ui_events e where ${where(sql, f)}`,
        sql`
            select e.path,
                   count(*) filter (where e.event = 'page_view')::int as views,
                   count(distinct e.user_id)::int as people,
                   percentile_cont(0.5) within group (order by e.duration_ms) filter (where e.event = 'page_view') as median_ms,
                   avg((e.details->>'clicks')::numeric) filter (where e.event = 'page_view') as clicks_per_view,
                   count(*) filter (where e.event = 'rage_click')::int as rage,
                   count(*) filter (where e.event = 'dead_click')::int as dead,
                   count(*) filter (where e.event = 'form_abandon')::int as abandons,
                   count(*) filter (where e.event in ('error', 'api_error'))::int as errors
            from ui_events e where ${where(sql, f)}
            group by e.path
            order by count(*) filter (where e.event in ('rage_click', 'dead_click', 'form_abandon', 'error', 'api_error')) desc,
                     count(*) filter (where e.event = 'page_view') desc
            limit ${LIST_LIMIT}`,
        topByTarget(sql, f, 'rage_click'),
        topByTarget(sql, f, 'dead_click'),
        topByTarget(sql, f, 'form_abandon'),
        sql`
            select e.path, e.event, e.target, (e.details->>'status')::int as status,
                   count(*)::int as count, count(distinct e.user_id)::int as people, max(e.occurred_at) as last_at
            from ui_events e
            where ${where(sql, f)} and e.event in ('error', 'api_error')
            group by e.path, e.event, e.target, (e.details->>'status')
            order by count(*) desc
            limit ${LIST_LIMIT}`,
        sql`
            select e.path, e.target, count(*)::int as count, count(distinct e.user_id)::int as people
            from ui_events e
            where ${where(sql, f)} and e.event = 'click'
            group by e.path, e.target
            order by count(*) desc
            limit ${LIST_LIMIT}`,
        sql`
            select e.user_id, ${sql.unsafe(NAME_SQL)} as name, max(e.user_role) as role,
                   count(distinct e.session_id)::int as sessions,
                   coalesce(sum(e.duration_ms) filter (where e.event = 'page_view'), 0)::bigint as active_ms,
                   count(*) filter (where e.event = 'click')::int as clicks,
                   count(*) filter (where e.event = 'rage_click')::int as rage,
                   count(*) filter (where e.event = 'dead_click')::int as dead,
                   count(*) filter (where e.event = 'form_abandon')::int as abandons,
                   count(*) filter (where e.event in ('error', 'api_error'))::int as errors,
                   max(e.occurred_at) as last_at
            from ui_events e
            left join users u on u.id::text = e.user_id
            where ${where(sql, f)} and e.user_id is not null
            group by e.user_id, u.first_name, u.last_name, u.username, u.email
            order by count(*) desc`,
        // Список людей для отбора — за 90 дней, независимо от выбранного человека.
        sql`
            select distinct e.user_id, ${sql.unsafe(NAME_SQL)} as name
            from ui_events e
            left join users u on u.id::text = e.user_id
            where e.occurred_at >= now() - interval '90 days' and e.user_id is not null
            order by 2`,
    ]);

    const s = summaryRows[0] || {};
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? ''));

    return {
        summary: {
            events: n(s.events), people: n(s.people), sessions: n(s.sessions), pageViews: n(s.page_views),
            rageClicks: n(s.rage), deadClicks: n(s.dead), formAbandons: n(s.abandons), errors: n(s.errors),
        },
        screens: screenRows.map((r) => ({
            path: r.path, views: n(r.views), people: n(r.people),
            medianSec: r.median_ms === null ? null : Math.round(n(r.median_ms) / 1000),
            clicksPerView: r.clicks_per_view === null ? null : Math.round(n(r.clicks_per_view) * 10) / 10,
            rage: n(r.rage), dead: n(r.dead), abandons: n(r.abandons), errors: n(r.errors),
        })),
        rage: rageRows.map((r) => ({ path: r.path, target: r.target, count: n(r.count), people: n(r.people), lastAt: iso(r.last_at) })),
        dead: deadRows.map((r) => ({
            path: r.path, target: r.target, count: n(r.count), people: n(r.people),
            pointerShare: Math.round(n(r.pointer_share) * 100), lastAt: iso(r.last_at),
        })),
        abandons: abandonRows.map((r) => ({ path: r.path, target: r.target, count: n(r.count), people: n(r.people), lastAt: iso(r.last_at) })),
        errors: errorRows.map((r) => ({
            path: r.path, event: r.event, target: r.target, status: r.status === null ? null : n(r.status),
            count: n(r.count), people: n(r.people), lastAt: iso(r.last_at),
        })),
        buttons: buttonRows.map((r) => ({ path: r.path, target: r.target, count: n(r.count), people: n(r.people) })),
        people: peopleRows.map((r) => ({
            userId: r.user_id, name: r.name, role: r.role, sessions: n(r.sessions),
            activeMin: Math.round(n(r.active_ms) / 60000), clicks: n(r.clicks), rage: n(r.rage), dead: n(r.dead),
            abandons: n(r.abandons), errors: n(r.errors), lastAt: iso(r.last_at),
        })),
        users: userRows.map((r) => ({ userId: r.user_id, name: r.name })),
    };
}

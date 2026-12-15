// Отбор задач на день для бота-РОПа.
//
// Правила ровно те, что видно в данных, а не придуманные:
//
//   • «Счёт на оплате» конвертится в производство на 85 % за один день. Это
//     самое дорогое место воронки, и висящий счёт — потерянные деньги сегодня.
//   • У заказов в «Отложено» дата следующего контакта заполнена у всех, и у 124
//     она уже прошла. Это не холодная база, а невыполненные обещания.
//   • «Согласование параметров» даёт 29 %, договор — 78 %, и оба идут 8 дней.
//     Молчание на этих стадиях — прямая потеря.
//
// Пороги приходят из sales_rop_settings: в коде их нет, завтра они будут другими.

export type PresaleOrder = {
    orderId: number;
    number: string;
    client: string;
    statusCode: string;
    statusName: string;
    amount: number;
    managerId: number | null;
    /** Дата следующего контакта из карточки заказа, если проставлена. */
    contactDate: string | null;
    /** Когда по заказу последний раз что-то происходило. */
    lastTouchAt: string | null;
};

export type Task = {
    orderId: number;
    number: string;
    client: string;
    statusCode: string;
    statusName: string;
    amount: number;
    managerId: number | null;
    reasonCode:
        | 'invoice_stale'
        | 'contact_overdue'
        | 'contact_today'
        | 'deal_stale'
        | 'big_silence'
        | 'cold'
        | 'development'
        | 'reactivation'
        | 'client_touch'
        // Закрыт без разговора с клиентом — возвращён в работу.
        | 'cancel_unconfirmed'
        // Клиент написал письмо, а мы не ответили (ТЗ переписки §9, этап 3).
        | 'mail_unanswered';
    reasonText: string;
    weight: number;
    /**
     * Карточка клиента. Есть у задач блока «Развитие клиента»: там разговор с
     * клиентом, а не работа по заказу, и ссылка ведёт в карточку клиента
     * (решение владельца 08.12.2026).
     */
    clientCardId?: number | null;
};

/**
 * Два блока дня (решение владельца 28.10.2026).
 *
 * Менеджер читает список сверху вниз и берётся за первое. Пока развитие
 * клиента стояло вперемешку с живыми сделками, «напомнить о себе» оказывалось
 * выше висящего счёта: вес развития — все прошлые покупки клиента, а это
 * всегда больше одной текущей сделки. Поэтому порядок задаётся блоком, а не
 * суммой: сначала то, что уже в работе, и только потом работа вдолгую.
 */
export type TaskBlock = 'active' | 'development';

export const BLOCK_TITLE: Record<TaskBlock, string> = {
    active: 'Текущие активные заявки',
    development: 'Развитие клиента',
};

const BLOCK_OF: Record<Task['reasonCode'], TaskBlock> = {
    cancel_unconfirmed: 'active',
    mail_unanswered: 'active',
    invoice_stale: 'active',
    contact_overdue: 'active',
    contact_today: 'active',
    deal_stale: 'active',
    big_silence: 'active',
    cold: 'active',
    development: 'development',
    reactivation: 'development',
    client_touch: 'development',
};

/**
 * В какой блок идёт причина. Принимает и строку из базы: в `sales_rop_task`
 * лежат те же коды, а экран и панель плана читают их оттуда.
 */
export function taskBlock(reasonCode: string): TaskBlock {
    return BLOCK_OF[reasonCode as Task['reasonCode']] ?? 'active';
}

export const BLOCK_ORDER: Record<TaskBlock, number> = { active: 0, development: 1 };

/**
 * Порядок причин внутри блока.
 *
 * Просрочка вперёд денег: обещание, которое уже нарушено, дороже крупной
 * суммы, до которой ещё никто ничего не обещал. Живёт здесь, а не внутри
 * отбора, потому что тем же порядком список читают экран «Мой день» и панель
 * плана: они берут причину из `sales_rop_task`.
 */
export const REASON_ORDER: Record<Task['reasonCode'], number> = {
    // Закрытый без разговора — самый верх: это не новая работа, а
    // недоделанная старая, и откладывать её значит согласиться, что
    // клиента потеряли молча.
    cancel_unconfirmed: -1,
    // Письмо клиента без ответа — сразу за ним: клиент уже обратился
    // сам, молчать в ответ хуже, чем не позвонить первым.
    mail_unanswered: 0,
    invoice_stale: 0,
    contact_overdue: 1,
    contact_today: 2,
    deal_stale: 3,
    big_silence: 4,
    // Остывшие — всё ещё заявки в рабочих статусах, поэтому они закрывают
    // первый блок, а не уходят за развитие.
    cold: 5,
    // ↓ второй блок: работа вдолгую. Ниже всего, что в работе сейчас.
    development: 6,
    reactivation: 7,
    client_touch: 8,
};

/** Сравнение двух задач по блоку и причине: один порядок на все экраны. */
export function compareByPriority(
    a: { reasonCode: string; weight: number },
    b: { reasonCode: string; weight: number },
): number {
    return (
        BLOCK_ORDER[taskBlock(a.reasonCode)] - BLOCK_ORDER[taskBlock(b.reasonCode)] ||
        (REASON_ORDER[a.reasonCode as Task['reasonCode']] ?? 99) -
            (REASON_ORDER[b.reasonCode as Task['reasonCode']] ?? 99) ||
        b.weight - a.weight
    );
}

export type Thresholds = {
    invoiceStaleDays: number;
    /**
     * Граница свежей просрочки. До неё обещание ещё живо и его дожимают;
     * дальше — работа по остывшей базе, и её дают дозированно.
     */
    freshOverdueDays: number;
    /** Сколько остывших просрочек добавлять сверх плана. */
    coldPerDay: number;


    dealStaleDays: number;
    bigDealAmount: number;
    bigDealSilenceDays: number;
    tasksPerManager: number;
    /**
     * Сколько задач в день считаем посильной нормой вместе с собственными.
     *
     * У менеджера может быть четырнадцать своих звонков на сегодня — тогда
     * добавлять сверху ещё семь наших значит гарантировать, что не сделают ни
     * те, ни другие. Наши задачи заполняют остаток до нормы, но самое горячее
     * (висящий счёт) идёт всегда: там деньги, и их нельзя откладывать.
     */
    dailyTarget: number;
    minAlways: number;
};

/**
 * Запасной список рабочих статусов.
 *
 * Настоящий источник — status_settings.is_working в базе: разметку ведёт
 * человек, и она меняется. Список здесь нужен на случай, если таблица недоступна:
 * пустой план хуже неточного.
 */
export const PRESALE_STATUSES = [
    'prepayed',
    'availability',
    'raschet',
    'na-soglasovanii',
    'v-proscete',
    'otmenili-zakupku-smeta',
    'ozidanie-tz',
    'zapros-kontaktov',
    'otlozeno',
    'novyi-1',
] as const;

/**
 * Вероятность дойти до производства — измеренная по 2026 году, а не назначенная.
 * Нужна только для сортировки: она решает, что менеджер увидит первым.
 */
const WIN_RATE: Record<string, number> = {
    prepayed: 0.85,
    availability: 0.77,
    raschet: 0.78,
    'na-soglasovanii': 0.29,
    'v-proscete': 0.17,
    'zapros-kontaktov': 0.15,
    'ozidanie-tz': 0.14,
    otlozeno: 0.09,
    'novyi-1': 0.08,
    'ozhidanie-vykhoda-tendera': 0.07,
    tender: 0.04,
    'otmenili-zakupku-smeta': 0.05,
};

const DAY = 24 * 60 * 60 * 1000;

export function daysBetween(from: string | Date, to: string | Date): number {
    const a = new Date(from).getTime();
    const b = new Date(to).getTime();
    return Math.floor((b - a) / DAY);
}

export function plural(n: number, one: string, few: string, many: string): string {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
}

export const days = (n: number) => `${n} ${plural(n, 'день', 'дня', 'дней')}`;
export const purchases = (n: number) => `${n} ${plural(n, 'покупка', 'покупки', 'покупок')}`;

/**
 * Одна задача на заказ, даже если он подходит под несколько правил: список из
 * семи строк, где один и тот же заказ назван трижды, менеджер читать перестанет.
 * Правила идут по убыванию срочности.
 */
export function taskFor(order: PresaleOrder, today: string, t: Thresholds): Task | null {
    const silence = order.lastTouchAt ? daysBetween(order.lastTouchAt, today) : null;
    const contactIn = order.contactDate ? daysBetween(order.contactDate, today) : null;

    const make = (reasonCode: Task['reasonCode'], reasonText: string): Task => ({
        orderId: order.orderId,
        number: order.number,
        client: order.client,
        statusCode: order.statusCode,
        statusName: order.statusName,
        amount: order.amount,
        managerId: order.managerId,
        reasonCode,
        reasonText,
        weight: order.amount * (WIN_RATE[order.statusCode] ?? 0.05),
    });

    // Дата контакта в будущем — это решение человека: клиент попросил вернуться
    // в ноябре, менеджер так и записал. Такой заказ мы не трогаем ничем: ни
    // «счёт на оплате», ни «сделка стоит», ни «крупный молчит» здесь не
    // применимы — он не стоит, он ждёт назначенного срока.
    //
    // Инцидент 01.09.2026: заказ №53971 с датой 20.11 попал в план по правилу
    // «согласование без движения», и простановка даты затёрла ноябрь сегодняшним
    // числом. Стёрлась договорённость с клиентом, а менеджер получил заказ
    // обратно на два месяца раньше срока.
    //
    // Ирина Гордеева 03.11.2026 (доработка №77): «опять стоит задача №1 по
    // заказу 54013, хотя был обработан». Охрана стояла ниже правила «счёт
    // выставлен, оплаты нет», и у заказов на оплате будущая дата не защищала
    // ничего: созвон назначен на пятницу, а задача приходила каждое утро.
    if (contactIn !== null && contactIn < 0) return null;

    if (order.statusCode === 'prepayed' && (silence ?? 0) >= t.invoiceStaleDays) {
        return make('invoice_stale', `счёт выставлен, оплаты нет ${days(silence ?? 0)} — узнать, когда платят`);
    }

    if (contactIn !== null && contactIn > 0) {
        // Свежая просрочка — это нарушенное обещание, по нему звонят сегодня.
        // Остывшая — работа по базе: её тоже надо делать, но не вместо горячего.
        if (contactIn <= t.freshOverdueDays) {
            return make('contact_overdue', `обещали связаться ${days(contactIn)} назад — просрочено`);
        }
        return make('cold', `остыл: обещание ${days(contactIn)} назад, поднять или закрыть`);
    }

    if (contactIn === 0) {
        return make('contact_today', 'сегодня по плану звонок клиенту');
    }

    if (
        ['na-soglasovanii', 'raschet', 'availability', 'v-proscete', 'ozidanie-tz'].includes(order.statusCode) &&
        (silence ?? 0) >= t.dealStaleDays
    ) {
        return make('deal_stale', `${order.statusName.toLowerCase()} без движения ${days(silence ?? 0)}`);
    }

    if (order.amount >= t.bigDealAmount && (silence ?? 0) >= t.bigDealSilenceDays) {
        return make('big_silence', `крупный заказ молчит ${days(silence ?? 0)}`);
    }

    return null;
}

/**
 * Кандидаты на день: по задаче на заказ, отсортированные по приоритету.
 *
 * Отбор отделён от дозировки, потому что решающих стало двое. Код режет список
 * нормой дня (buildPlan ниже), а ИИ-РОП получает весь пул и выбирает сам
 * (lib/sales-rop/chief.ts). Кандидаты у них одни и те же: иначе два решения
 * нельзя сравнить, а сравнивать их придётся каждый день.
 */
export function buildCandidates(orders: PresaleOrder[], today: string, t: Thresholds): Map<number | null, Task[]> {
    const byManager = new Map<number | null, Task[]>();

    for (const order of orders) {
        const task = taskFor(order, today, t);
        if (!task) continue;
        const list = byManager.get(task.managerId) ?? [];
        list.push(task);
        byManager.set(task.managerId, list);
    }

    for (const list of Array.from(byManager.values())) list.sort(compareByPriority);
    return byManager;
}

/** Сколько работы посильно менеджеру сегодня. */
export type DayCapacity = {
    /** Норма дня с личным множителем. */
    dailyTarget: number;
    /** Потолок того, что бот добавляет сверх собственного плана менеджера. */
    perManager: number;
    /** Сколько новых заявок придёт — место под них резервируется первым. */
    intake: number;
    /** Сколько наших задач влезает после собственных звонков и заявок. */
    room: number;
};

/**
 * Норма дня одного человека.
 *
 * Общий коэффициент поднимал нагрузку всему отделу сразу, а люди разные: у
 * одной день не заполнен, у другой четырнадцать своих звонков. Пусто — значит
 * как у отдела. Границы те же, что у общего: десятикратная нагрузка на одного
 * человека — это не решение руководителя, а опечатка.
 *
 * Считается в одном месте: по этой норме и код режет список, и ИИ-РОП получает
 * предел, выше которого его решение не принимается.
 */
export function dayCapacity(params: {
    managerId: number | null;
    t: Thresholds;
    /** Собственные звонки менеджера на сегодня: они норму занимают, но не режутся. */
    ownCount: number;
    intakeByManager?: Map<number | null, number>;
    loadByManager?: Map<number | null, number>;
}): DayCapacity {
    const { t, managerId, ownCount } = params;
    // Заявки приходят каждый день и ждать не могут, поэтому место под них
    // резервируется до всего остального.
    const intake = Math.round(params.intakeByManager?.get(managerId) ?? 0);
    const personal = Math.min(2, Math.max(0.5, params.loadByManager?.get(managerId) ?? 1));
    const dailyTarget = Math.max(1, Math.round(t.dailyTarget * personal));
    const perManager = Math.max(1, Math.round(t.tasksPerManager * personal));
    const budget = dailyTarget - ownCount - intake;
    return { dailyTarget, perManager, intake, room: Math.max(t.minAlways, Math.min(perManager, budget)) };
}

/** Задачи, которые менеджер назначил себе сам: лимитом они не режутся никогда. */
export function ownTasks(list: Task[]): Task[] {
    return list.filter((x: Task) => x.reasonCode === 'contact_today');
}

/** Работа вдолгую: развитие, реактивация, отношения. */
export function longPlayTasks(list: Task[]): Task[] {
    return list.filter(
        (x: Task) =>
            x.reasonCode === 'development' || x.reasonCode === 'reactivation' || x.reasonCode === 'client_touch',
    );
}

/**
 * Сколько работы вдолгую даём в день.
 *
 * Обычно это малая доза сверх плана. Но у менеджера с сухим портфелем день
 * нечем наполнить, и тогда работа вдолгую добирает его до нормы — ровно так же,
 * как это делает код правил. Иначе один путь дал бы человеку девятнадцать дел,
 * а другой пять, и состав дня зависел бы от того, кто его собрал.
 */
export function longPlayRoom(params: { cap: DayCapacity; ownCount: number; base: number }): number {
    return Math.max(params.base, params.cap.dailyTarget - params.ownCount - params.cap.intake);
}

/** План на день: по задаче на заказ, не больше N на менеджера, дорогое — первым. */
export function buildPlan(
    orders: PresaleOrder[],
    today: string,
    t: Thresholds,
    /** Сколько новых заявок в день приходит менеджеру — их разбирают до плана. */
    intakeByManager: Map<number | null, number> = new Map(),
    /** Личный множитель нагрузки поверх общего. */
    loadByManager: Map<number | null, number> = new Map(),
): Map<number | null, Task[]> {
    const byManager = buildCandidates(orders, today, t);

    for (const [managerId, list] of Array.from(byManager.entries())) {
        // То, что менеджер сам назначил на сегодня, не режется лимитом никогда.
        // Это его собственный план из CRM, и если наш отбор его вытеснит, человек
        // решит, что работать надо только по присланному, — и свои договорённости
        // с клиентами пропустит.
        const own = ownTasks(list);
        const cap = dayCapacity({ managerId, t, ownCount: own.length, intakeByManager, loadByManager });

        const live = list
            .filter(
                (x: Task) =>
                    x.reasonCode !== 'cold' &&
                    x.reasonCode !== 'development' &&
                    x.reasonCode !== 'reactivation' &&
                    x.reasonCode !== 'client_touch' &&
                    x.reasonCode !== 'contact_today',
            )
            .slice(0, cap.room);
        // Развитие идёт сверх дневного лимита: это работа вдолгую, и если её
        // резать первой, она не делается никогда — а цель в 300 постоянных
        // клиентов достигается только ею.
        const dev = longPlayTasks(list);

        // Остывшими добираем день до нормы. У одного менеджера четырнадцать
        // своих звонков и добавлять нечего, у другого четыре — и его день
        // наполовину пуст, хотя в базе лежат сотни остывших заказов. Недогруз —
        // такая же потеря, как перегруз.
        //
        // Дорогое вперёд: если разбирать остывшую базу, то начиная с крупных.
        const shortfall = Math.max(0, cap.dailyTarget - own.length - cap.intake - live.length);

        // День уже полон собственными звонками и разбором заявок — остывших не
        // добавляем вовсе. Норма существует, чтобы её соблюдать в обе стороны:
        // список, который заведомо не сделать, не выполняют весь, а не частично.
        const cold =
            shortfall === 0
                ? []
                : list
                      .filter((x: Task) => x.reasonCode === 'cold')
                      .sort((a: Task, b: Task) => b.amount - a.amount)
                      .slice(0, Math.max(t.coldPerDay, shortfall));
        // Свои плановые звонки идут первыми: это обещания, данные клиентам.
        // Развитие — последним: оно и есть второй блок дня.
        byManager.set(managerId, [...own, ...live, ...cold, ...dev]);
    }

    return byManager;
}

/**
 * Ключ работы на день: один заказ — одна строка, клиент без заказа — по имени.
 *
 * Лежит здесь, а не рядом с записью в базу, потому что по этому же ключу
 * ИИ-РОП называет выбранные задачи, а код проверяет, что он не выдумал работу,
 * которой в пуле не было.
 */
export function taskKey(t: Task): string {
    return Number(t.orderId) > 0
        ? `order:${Number(t.orderId)}`
        : `client:${t.managerId ?? '-'}:${String(t.client ?? '').trim().toLowerCase()}`;
}

/** Строка плана для `sales_rop_task`. */
export function taskRow(date: string, t: Task) {
    return {
        plan_date: date,
        task_key: taskKey(t),
        manager_id: t.managerId,
        order_id: t.orderId,
        order_number: t.number,
        client: t.client,
        status_code: t.statusCode,
        status_name: t.statusName,
        amount: t.amount,
        reason_code: t.reasonCode,
        reason_text: t.reasonText,
        weight: t.weight,
        client_card_id: t.clientCardId ?? null,
    };
}

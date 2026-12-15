/**
 * Курсы тренажёра по ролям. Уроки — данными; движок — `components/training/Trainer.tsx`.
 *
 * Уроки подсвечивают только то, что в интерфейсе уже есть (метки `data-train`
 * на экранах), своих полей и кнопок в экраны не добавляют. Текст сверен с
 * инструкцией `docs/instructions/client-development.md`.
 */
import type { AppRole } from '@/lib/auth';
import type { TrainCourse } from './types';

const CLIENT_CARD = /^\/clients\/(?!development(?:\/|$))[^/]+$/;
const onClientCard = () => typeof window !== 'undefined' && CLIENT_CARD.test(window.location.pathname);
const menu = (href: string) => `aside[data-ui-audit-zone="sidebar"] a[href="${href}"]`;
/**
 * «Мой день» менеджера. У руководителя на /analytics — день отдела, поэтому
 * ему урок открывает день менеджера в режиме проверки: нажатия там на день
 * менеджера не влияют (`/api/sales-rop/now`, preview).
 */
const LEADERS: AppRole[] = ['admin', 'rop'];
const myDay = (role: AppRole) => (LEADERS.includes(role) ? '/analytics/now' : '/analytics');
const previewPicked = () => typeof window !== 'undefined' && Number(new URLSearchParams(window.location.search).get('as')) > 0;
/** Новый заказ на клиента, чья карточка открыта: та же ссылка, что у кнопки «+ Новый заказ». */
const newOrderForClient = () => {
    if (typeof document === 'undefined') return '/orders/new';
    return document.querySelector('[data-train="client-new-order"]')?.getAttribute('href') || '/orders/new';
};
/**
 * Поле заполнено и человек перестал печатать (полторы секунды без изменений):
 * иначе шаг закрывался на пятой букве и обрывал фразу на середине.
 */
const fieldFilled = (selector: string, min: number) => {
    let last = '';
    let since = 0;
    return () => {
        if (typeof document === 'undefined') return false;
        const el = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
        const value = el?.value.trim() ?? '';
        if (value !== last) { last = value; since = Date.now(); return false; }
        return value.length >= min && Date.now() - since >= 1500;
    };
};

/** Менеджер по развитию клиентов (роль client_dev). */
const CLIENT_DEV: TrainCourse = {
    id: 'client-dev',
    title: 'Менеджер по развитию клиентов',
    lessons: [
        {
            id: 'where',
            title: 'Урок 1. Где что лежит',
            about: 'Меню: Мой день, клиенты, зарплата, справка',
            mins: 4,
            steps: [
                {
                    title: 'Здравствуйте!',
                    path: '/analytics',
                    text: 'Я проведу вас по рабочему дню в ОКК шаг за шагом: дам задание, подсвечу нужное место '
                        + 'синей рамкой и подожду, пока вы его выполните.\n'
                        + 'Сам я запускаюсь только при первом входе. Пройти уроки снова — кнопка «🎓 Тренажёр» '
                        + 'в шапке, рядом с названием раздела.',
                },
                {
                    title: 'Меню',
                    path: '/analytics',
                    target: 'aside[data-ui-audit-zone="sidebar"]',
                    lock: true,
                    text: 'Слева — разделы, с которыми вы работаете.',
                },
                {
                    title: 'Мой день',
                    path: '/analytics',
                    target: menu('/analytics'),
                    await: 'click',
                    text: 'Главный экран. Каждое утро здесь план: клиенты, которым нужно позвонить сегодня.',
                    task: 'Нажмите «Мой день» в меню.',
                },
                {
                    title: 'Клиенты',
                    path: '/analytics',
                    target: menu('/clients'),
                    await: 'click',
                    text: 'Список всех клиентов компании. Отсюда открывается карточка любого клиента: '
                        + 'что покупал, звонки, контакты.',
                    task: 'Нажмите «Клиенты» в меню.',
                },
                {
                    title: 'Моя зарплата',
                    path: '/clients',
                    target: menu('/salary/my'),
                    lock: true,
                    text: 'Сколько вы заработали в этом месяце и за что: оклад и премии по заявкам.',
                },
                {
                    title: 'Справка',
                    path: '/clients',
                    target: menu('/help'),
                    lock: true,
                    text: 'Инструкции по работе. Про ваш день — статья «Развитие клиентов».',
                },
            ],
        },
        {
            id: 'my-day',
            title: 'Урок 2. Мой день',
            about: 'План на день, работа по одному клиенту, кнопка «Дальше»',
            mins: 5,
            steps: [
                {
                    title: 'Режим проверки',
                    roles: LEADERS,
                    path: '/analytics/now?as=pick',
                    target: '[data-train="now-pick"]',
                    waitFor: previewPicked,
                    text: 'У вас «Мой день» — день отдела. Чтобы увидеть экран менеджера по развитию, откроем его день '
                        + 'в режиме проверки: ваши нажатия на его день не влияют.',
                    task: 'Выберите «Ярослав».',
                },
                {
                    title: 'Как устроен день',
                    path: myDay,
                    text: 'Каждое утро ОКК собирает план: клиенты компании, которые больше года ничего не покупали. '
                        + 'Сначала те, кто покупал 2 раза и больше, внутри — по сумме покупок. '
                        + 'Норма — не меньше 100 клиентов в день.',
                },
                {
                    title: 'Сначала — план',
                    path: myDay,
                    target: '[data-train="now-plan"]',
                    lock: true,
                    missing: 'План на сегодня уже прочитан — вместо него сразу открыта работа. '
                        + 'Завтра утром здесь будет новый список.',
                    text: 'Утром вы видите весь список на день. Прочитайте его целиком: так понятно, сколько работы впереди.',
                },
                {
                    title: 'Начать работу',
                    path: myDay,
                    target: '[data-train="now-plan-read"]',
                    await: 'click',
                    missing: 'Работа уже начата — этот шаг пропускаем.',
                    text: 'Когда план прочитан, нажмите кнопку внизу списка — откроется первый клиент.',
                    task: 'Нажмите кнопку под планом.',
                },
                {
                    title: 'Что сделать по клиенту',
                    path: myDay,
                    target: '[data-train="now-hints"]',
                    lock: true,
                    missing: 'Сейчас клиента на экране нет: план пуст или уже отработан. '
                        + 'В работе здесь будет подсказка, что осталось сделать по клиенту.',
                    text: 'Над карточкой — что осталось сделать по клиенту: поговорить с ним и записать итог '
                        + '(дату следующего контакта, задачу с датой или новый заказ). '
                        + 'Не дозвонились — следующая попытка встанет сама.',
                },
                {
                    title: 'Карточка клиента',
                    path: myDay,
                    target: '[data-now-order-frame]',
                    lock: true,
                    missing: 'Карточки сейчас нет — клиентов на этот момент в плане не осталось.',
                    text: 'Ниже сразу открыта карточка клиента: что он покупал, когда, на какую сумму, '
                        + 'что ему предложить и о чём спросить. Её разберём в следующем уроке.',
                },
                {
                    title: 'Кнопка «Дальше»',
                    path: myDay,
                    target: '[data-train="now-next"]',
                    lock: true,
                    missing: '«Дальше» появится здесь, когда по клиенту всё сделано.',
                    text: 'Сделали всё по клиенту — появляется «Дальше», и ОКК открывает следующего. '
                        + 'Так, по одному, до конца плана.',
                },
                {
                    title: 'Счётчик дня',
                    path: myDay,
                    target: '[data-ui-audit-zone="day-progress"]',
                    lock: true,
                    missing: 'Счётчик виден в шапке на широком экране.',
                    text: 'В шапке — сколько клиентов из плана уже сделано и сколько осталось.',
                },
            ],
        },
        {
            id: 'client-card',
            title: 'Урок 3. Карточка клиента',
            about: 'Что покупал, звонок, заявка на письмо, итог',
            mins: 6,
            steps: [
                {
                    title: 'Откройте клиента',
                    path: '/clients',
                    pathMatch: /^\/clients(\/(?!development(?:\/|$))[^/]+)?$/,
                    free: true,
                    target: 'main',
                    waitFor: onClientCard,
                    text: 'В работе карточка откроется сама из «Моего дня». Сейчас откроем любую для примера.',
                    task: 'Найдите в списке любого клиента и откройте его карточку.',
                },
                {
                    title: 'Шапка карточки',
                    pathMatch: CLIENT_CARD,
                    path: '/clients',
                    target: '[data-train="client-head"]',
                    lock: true,
                    text: 'Название клиента и кнопка «+ Новый заказ». Ею вы заводите заказ, когда клиент назвал потребность. '
                        + 'Заказ откроется в новой вкладке, «Мой день» останется на месте.',
                },
                {
                    title: 'Сколько покупал',
                    pathMatch: CLIENT_CARD,
                    path: '/clients',
                    target: '[data-train="client-stats"]',
                    lock: true,
                    text: 'Сколько заказов, на какую сумму и средний чек. С этого начинается разговор: '
                        + 'вы знаете, с каким клиентом говорите.',
                },
                {
                    title: 'Что брал',
                    pathMatch: CLIENT_CARD,
                    path: '/clients',
                    target: '[data-train="client-orders"]',
                    lock: true,
                    text: 'Все заказы клиента. По ним видно, что он брал и когда последний раз. '
                        + 'Предложите соседнее — и спросите: «Что ещё вам изготовить?»',
                },
                {
                    title: 'Позвонить',
                    pathMatch: CLIENT_CARD,
                    path: '/clients',
                    target: '[data-train="client-call"]',
                    lock: true,
                    text: 'Нажмите номер — звонок пойдёт через телефон ОКК, и разговор запишется в карточку.',
                },
                {
                    title: 'Заявка на письмо',
                    pathMatch: CLIENT_CARD,
                    path: '/clients',
                    target: '[data-train="client-letter"]',
                    lock: true,
                    text: 'Сами вы писем не отправляете. Клиент просит прислать на почту — напишите здесь, что прислать, и нажмите «Передать ИИ ОКК». '
                        + 'ИИ ОКК сразу отправит подборку товаров или ссылку на сайт на почту из карточки. Расчёт, КП или счёт — это новый заказ, о нём следующий урок.',
                },
                {
                    title: 'Итог разговора',
                    pathMatch: CLIENT_CARD,
                    path: '/clients',
                    target: '[data-train="client-note"]',
                    lock: true,
                    text: 'После каждого разговора запишите здесь, чем он закончился, и поставьте дату следующего контакта. '
                        + 'Итогом считается и новый заказ. Записали итог — в «Моём дне» появится «Дальше».',
                },
                {
                    title: 'Звонки клиента',
                    pathMatch: CLIENT_CARD,
                    path: '/clients',
                    target: '[data-train="client-calls"]',
                    lock: true,
                    missing: 'Звонки — в правой колонке карточки, ниже заказов.',
                    text: 'Все прошлые разговоры с клиентом, с записью. Перед звонком полезно послушать последний.',
                },
                {
                    title: 'О компании',
                    pathMatch: CLIENT_CARD,
                    path: '/clients',
                    target: '[data-train="client-about"]',
                    lock: true,
                    text: 'Чем занимается компания, регион, действует ли она. «Скорее посредник» значит, что компания торгует, '
                        + 'с ней другой разговор, чем с конечным заказчиком.',
                },
            ],
        },
        {
            id: 'handoff',
            title: 'Урок 4. Нашли потребность — передайте заявку',
            about: 'Новый заказ и что нужно клиенту',
            mins: 5,
            steps: [
                {
                    title: 'Откройте клиента',
                    path: '/clients',
                    pathMatch: /^\/clients(\/(?!development(?:\/|$))[^/]+)?$/,
                    free: true,
                    target: 'main',
                    waitFor: onClientCard,
                    text: 'Заказ заводится из карточки клиента. Для примера откроем любую.',
                    task: 'Найдите в списке любого клиента и откройте его карточку.',
                },
                {
                    title: 'Кнопка «+ Новый заказ»',
                    pathMatch: CLIENT_CARD,
                    path: '/clients',
                    target: '[data-train="client-new-order"]',
                    lock: true,
                    text: 'Клиент назвал, что ему нужно, — нажимаете «+ Новый заказ». В работе заказ откроется в новой вкладке, '
                        + 'а «Мой день» останется на месте. Сейчас откроем его прямо здесь.',
                },
                {
                    title: 'Клиент уже в заказе',
                    path: newOrderForClient,
                    target: '[data-train="order-new-client"]',
                    lock: true,
                    text: 'Это новый заказ. Компания, контакты и менеджер клиента уже стоят — из карточки. '
                        + 'Статус «Новый» поставится сам, менять здесь ничего не нужно.',
                },
                {
                    title: 'Что нужно клиенту',
                    path: '/orders/new',
                    target: '[data-train="order-new-need"]',
                    waitFor: fieldFilled('[data-train="order-new-need"] textarea', 5),
                    text: 'Сюда — потребность своими словами: что нужно клиенту и что прислать (расчёт, КП, счёт). '
                        + 'Товар подбирать не нужно: его подберёт менеджер ОП. Дальше — «Сохранить».',
                    task: 'Напишите для примера: «шкаф для баллонов 2 шт, нужен расчёт под их размеры».',
                },
                {
                    title: 'Заказ ушёл менеджеру',
                    text: 'После «Сохранить» заказ сразу уходит менеджеру, за которым закреплён клиент, и встаёт в его «Мой день». '
                        + 'Вам заказ остаётся только на просмотр: вы работаете с карточкой клиента.',
                },
                {
                    title: 'Что дальше',
                    path: '/analytics',
                    text: 'Менеджер ОП принимает заявку и ведёт сделку до оплаты, а в заказе остаётся, что клиента разбудили вы. '
                        + 'Дальше — следующий клиент в «Моём дне».',
                },
            ],
        },
        {
            id: 'salary',
            title: 'Урок 5. Зарплата',
            about: 'Оклад и две премии',
            mins: 2,
            steps: [
                {
                    title: 'Моя зарплата',
                    path: '/salary/my',
                    target: 'main',
                    lock: true,
                    text: 'Ваша зарплата за месяц, по строкам. Из чего она складывается:\n'
                        + '• оклад;\n'
                        + '• премия за каждую заявку, которую менеджер ОП принял в работу в этом месяце;\n'
                        + '• премия за каждый заказ по вашей заявке, переданный в производство в этом месяце.\n'
                        + 'Каждая премия раскрывается списком заказов.',
                },
            ],
        },
        {
            id: 'talk',
            title: 'Урок 6. Разговор',
            about: 'Свои звонки, подготовка и учебный звонок',
            mins: 15,
            steps: [
                {
                    title: 'Зачем этот урок',
                    path: '/analytics',
                    text: 'Ваша задача — не продать то же самое ещё раз, а разговорить клиента: узнать, что ему нужно ещё, и рассказать, что ЗМК делает много другого.\n'
                        + 'Хватит, чтобы клиент сказал «да, это интересно» про конкретный товар или категорию. Дальше — новый заказ из карточки клиента.\n'
                        + 'В уроке три части: ваши звонки, подготовка и учебный звонок.',
                },
                {
                    title: 'Ваши звонки',
                    activity: 'talk-calls',
                    text: 'Что вы сказали, что не так и как сказать лучше.',
                },
                {
                    title: 'Подготовка перед набором',
                    activity: 'talk-prep',
                    text: 'Клиент из вашего плана. До звонка нужно знать три вещи.',
                },
                {
                    title: 'Учебный звонок',
                    activity: 'talk-role',
                    text: 'Клиента играет ИИ. Настоящему клиенту звонок не уходит и никуда не записывается. Говорите, как в жизни: во время разговора подсказок не будет, разбор — сразу после.',
                },
                {
                    title: 'Курс пройден',
                    path: '/analytics',
                    text: 'Это всё. Вопрос по работе — в «Справке», статья «Развитие клиентов». '
                        + 'Что-то неудобно — напишите в «Доработки». Пройти уроки ещё раз — кнопка «Тренажёр» в шапке.',
                },
            ],
        },
    ],
};

const COURSES_BY_ROLE: Partial<Record<AppRole, TrainCourse>> = {
    client_dev: CLIENT_DEV,
};

/** Все курсы — владельцу, чтобы проверить их у себя. */
export const ALL_COURSES: TrainCourse[] = [CLIENT_DEV];

export function courseForRole(role: AppRole | null | undefined): TrainCourse | null {
    if (!role) return null;
    return COURSES_BY_ROLE[role] ?? null;
}

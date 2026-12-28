/**
 * Наполнение РАГ-базы dialog_knowledge приёмами из ВХОДЯЩИХ звонков (клиент звонит сам).
 * Читатель — голосовой помощник «Василиса»: как наши менеджеры ведут разговор, когда
 * на завод звонит новый или постоянный клиент.
 *
 * Отличия от scripts/seed_dialog_knowledge.ts (летний наполнитель по выигранным заказам):
 *   - корпус: raw_telphin_calls, direction='incoming', расшифровка > MIN_LEN символов, окно N мес;
 *   - приоритет: звонки, после которых по тому же номеру (последние 7 цифр) в течение 3 дней
 *     создан заказ; дальше — остальные по убыванию длины разговора;
 *   - извлекаются ПРИЁМЫ ведения разговора (выявление потребности, взятие контакта, ответ на
 *     вопрос о цене, счёт/документы, сроки, доставка, наличие, кто мы), без персональных данных
 *     и без конкретных цен;
 *   - юниты помечены metadata.source='inbound' + metadata.stage, slug inbound:<event_id>:<n>;
 *   - дедуп (cosine > DEDUP по situation) — и с уже лежащими в таблице строками, и между новыми;
 *   - бюджет: прогон сам останавливается, когда расход OpenAI доходит до --budget долларов.
 *
 * Новых таблиц/колонок нет. Существующие строки не трогаются (ON CONFLICT по slug только для inbound:*).
 *
 * Запуск (из каталога с node_modules и .env.local):
 *   npx tsx --env-file=.env.local <путь>/scripts/seed_inbound_dialog_knowledge.ts --limit 50 --dry-run --out /tmp/pilot.json
 *   npx tsx --env-file=.env.local <путь>/scripts/seed_inbound_dialog_knowledge.ts --limit 1500 --budget 3.5
 * Флаги:
 *   --months N      окно по дате звонка (6)
 *   --limit N       сколько звонков взять из приоритетной очереди
 *   --offset N      пропустить первые N звонков очереди
 *   --min-len N     минимальная длина расшифровки (400)
 *   --budget USD    стоп по расходу OpenAI (3.5)
 *   --dry-run       ничего не писать в БД, юниты — в --out
 *   --out PATH      JSON с извлечёнными юнитами (для просмотра глазами)
 *   --state PATH    файл с уже разобранными event_id (повторный запуск их пропускает)
 */
import postgres from 'postgres';
import { getOpenAIClient } from '../utils/openai';
import { MODELS } from '../lib/ai/models';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function argVal(flag: string): string | undefined {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

const MONTHS = Number(argVal('--months') ?? 6);
const LIMIT = argVal('--limit') ? Number(argVal('--limit')) : null;
const OFFSET = Number(argVal('--offset') ?? 0);
const MIN_LEN = Number(argVal('--min-len') ?? 400);
const BUDGET = Number(argVal('--budget') ?? 3.5);
const DRY = process.argv.includes('--dry-run');
const OUT = argVal('--out');
const STATE = argVal('--state') ?? path.join(os.tmpdir(), 'seed_inbound_dialog_state.json');
const CONCURRENCY = 8;
const DEDUP = 0.92;
const ORDER_WINDOW_MS = 3 * 864e5;

// Цены OpenAI, $ за 1M токенов
const PRICE = { in: 0.15, out: 0.6, emb: 0.02 };
const usage = { in: 0, out: 0, emb: 0 };
const cost = () => (usage.in * PRICE.in + usage.out * PRICE.out + usage.emb * PRICE.emb) / 1e6;

const BOT_DOMAINS = new Set(['продажа', 'товар', 'логистика_сроки']);
const DISPUTE_DOMAINS = new Set(['рекламация', 'возврат', 'суд_претензия']);
const VALID_DOMAINS = new Set([...BOT_DOMAINS, ...DISPUTE_DOMAINS, 'прочее']);
const STAGES = new Set([
    'приветствие', 'выявление_потребности', 'подбор_изделия', 'вопрос_цены', 'взятие_контакта',
    'счёт_документы', 'оплата', 'сроки', 'доставка', 'наличие', 'постоянный_клиент', 'переадресация', 'закрытие',
    'рекламация', 'возврат', 'претензия',
]);

// Входящий звонок — это всегда работа отдела продаж: юнит без домена/«прочее» относим к продаже,
// если звонок не спорный (спорный остаётся в карантине через callDispute).
function normalizeDomain(unitDomain: string | undefined, callDomain: string): string {
    if (unitDomain && VALID_DOMAINS.has(unitDomain) && unitDomain !== 'прочее') return unitDomain;
    if (DISPUTE_DOMAINS.has(callDomain)) return callDomain;
    return 'продажа';
}

const EXTRACTOR_PROMPT = `Ты — методист отдела продаж завода ЗМК (производит шкафы для ЛВЖ и газовых баллонов, шкафы для АКБ, муфельные печи, сушильные шкафы, верстаки, промышленную мебель, металлоконструкции). Перед тобой расшифровка ВХОДЯЩЕГО звонка: клиент сам позвонил на завод.
Цель — научить голосового помощника, который будет брать трубку вместо менеджера, вести разговор так же хорошо, как наши лучшие менеджеры.

РОЛИ: метки "Менеджер:"/"Клиент:" часто перепутаны. Определи сам: МЕНЕДЖЕР — тот, кто представляется от компании ("Компания ЗМК", "ЗМК, добрый день"), отвечает про изделия, заказ, счёт. КЛИЕНТ — позвонивший. Неясно — role_confidence:"low".

ОЦЕНКА ЗВОНКА (call_quality):
- "good" — менеджер вежлив, по делу, выясняет потребность / даёт полезный ответ / берёт контакт / договаривается о следующем шаге.
- "poor" — менеджер ошибся, нагрубил, отмахнулся ("не знаю", "звоните потом" без контакта), дал неверную информацию.
- "junk" — автоответчик, обрыв, тишина, ошиблись номером, спам, поставщик что-то предлагает заводу, звонок без сути, внутренний разговор сотрудников.
Для "poor" и "junk" — units:[].

ДОМЕН звонка (primary_domain) — один из: "продажа" (покупка, цена, КП, счёт, оплата, документы, контакт), "товар" (подбор изделия, характеристики, ассортимент), "логистика_сроки" (сроки изготовления, отгрузка, доставка, наличие), "рекламация" (брак, недокомплект, жалоба), "возврат" (вернуть деньги, отказ с деньгами), "суд_претензия" (суд, юрист, претензия, неустойка), "прочее" (переадресация, пусто). При любом признаке спора ставь спорный домен.

ИЗВЛЕЧЕНИЕ units — ПЕРЕНОСИМЫЕ ПРИЁМЫ: «ситуация клиента → как хорошо повёл себя менеджер». Обычно 1–4 на хороший звонок, 0 — если нечему учиться. Что ценно:
- как менеджер выясняет потребность: какое изделие, размеры, количество, для чего/какие условия, срочность, есть ли ТЗ или чертёж;
- как берёт контакт: компания, ИНН, почта, телефон, имя — и зачем (выставить счёт, прислать КП);
- как отвечает на "сколько стоит" (без конкретных сумм: уточняет параметры, обещает расчёт/КП, называет порядок цены словами "зависит от…");
- счёт, договор, закрывающие документы, оплата, предоплата;
- сроки изготовления, отгрузка, доставка, самовывоз, наличие на складе;
- постоянный клиент звонит с вопросом по своему заказу — как менеджер находит и отвечает;
- как менеджер представляет компанию и объясняет, куда клиент попал (что мы производим, что перепродаём);
- как переводит на нужного сотрудника или обещает перезвон и фиксирует следующий шаг;
- факты о нашем порядке работы (делаем по своим размерам, работаем с юрлицами и физлицами, доставка ТК и т.п.).
НЕ бери: приветствия без смысла, "да/угу/секунду", болтовню, детали одного конкретного заказа, которые не пригодятся в другом разговоре, ошибки менеджера.

ЗАПРЕЩЕНО в тексте юнитов: имена, фамилии, названия компаний клиентов, телефоны, почты, ИНН, номера заказов и счетов, адреса, конкретные суммы и цены в рублях. Заменяй обобщением ("клиент из организации", "на почту", "сумма по счёту"). Цены НЕ превращай в правила — только приём, как отвечать на вопрос о цене. Сроки можно в общем виде, если менеджер их назвал как типовые ("обычно изготовление 10–15 рабочих дней"), но с пометкой "обычно".

ПЕРЕД ОТВЕТОМ перечитай каждый юнит: если в нём осталось имя человека (в том числе имя менеджера или клиента в обращении), название компании клиента, город/адрес клиента, сумма словами ("миллион", "тысяч") — перепиши обобщённо или выкинь юнит.

Каждый unit:
- domain: "продажа" | "товар" | "логистика_сроки" | спорный домен (если юнит про спор). "прочее" для юнитов не используй;
- stage: один из ${[...STAGES].join(', ')};
- type: краткий тип (например "выявление_потребности","взятие_контакта","вопрос_цены","счёт_документы","срок_изготовления","доставка","наличие","ассортимент","характеристика_товара","представление_компании","переадресация","приём_закрытия","сигнал_рекламации","сигнал_возврата","сигнал_суд");
- customer_utterance: вопрос или просьба клиента, с которой он ОТКРЫВАЕТ тему, — как он сказал бы это по телефону, обобщённо (по ней идёт поиск). НЕ бери прощания, "спасибо", "понял", "ага", реплики-подтверждения, обрывки и фразы, не понятные без контекста;
- manager_response: ГОТОВЫЙ ОТВЕТ, который помощник может произнести клиенту сам, — прямой речью от лица завода, 1–3 предложения, в стиле лучшего менеджера: ответ по сути + встречный уточняющий вопрос или следующий шаг (например: "Да, мы производители, шкафы делаем под заказ. Подскажите, на сколько пар и какие габариты помещения? Пришлите запрос на почту — подготовим предложение"). НЕ пиши "Менеджер уточняет…", "что важно для клиента" — только сама речь;
- comment: какой приём здесь работает (1 фраза, например "встречный вопрос про количество и размеры вместо голой цены");
- value: 1–3 — насколько это пригодится в ДРУГОМ входящем звонке (3 — типовая ситуация и сильный ответ, 1 — частный случай). Юниты с value 1 не включай.

Ответь СТРОГО JSON: {"call_quality":"good"|"poor"|"junk","client_kind":"новый"|"постоянный"|"неясно","primary_domain":"...","role_confidence":"high"|"low","units":[...]}`;

type Unit = { domain: string; stage?: string; type?: string; customer_utterance: string; manager_response: string; comment?: string; value?: number };
type Extraction = { call_quality?: string; client_kind?: string; primary_domain: string; role_confidence: string; units?: Unit[] };
type Call = { event_id: number; transcript: string; started_at: Date; duration_sec: number | null; from_number_normalized: string | null; order_number?: string | null };

// Общий клиент: он сам приводит параметры под модель.
const openai = getOpenAIClient();

async function extract(transcript: string): Promise<Extraction> {
    const r = await openai.chat.completions.create({
        model: MODELS.fast,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
            { role: 'system', content: EXTRACTOR_PROMPT },
            { role: 'user', content: transcript.slice(0, 12000) },
        ],
    });
    usage.in += r.usage?.prompt_tokens ?? 0;
    usage.out += r.usage?.completion_tokens ?? 0;
    return JSON.parse(r.choices[0].message.content || '{}');
}

async function embedMany(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const r = await openai.embeddings.create({ model: 'text-embedding-3-small', input: texts.map((t) => t.replace(/\n/g, ' ')) });
    usage.emb += r.usage?.total_tokens ?? 0;
    return r.data.map((d) => d.embedding);
}

const dot = (a: number[], b: number[]) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

// Страховка от персональных данных, которые модель могла пропустить
// robsobaka / «собака» — так STT записывает продиктованный адрес почты, он искажён: такие юниты не берём
const PII = [/\S+@\S+\.\S+/, /robsobaka|собака/i, /\d[\d\s\-()]{6,}\d/, /\b\d{10,12}\b/, /\d+\s?(?:тыс|руб|₽|т\.р)/i];
const SUMS_WORDS = /(миллион|тысяч|рубл)/i;
// Частые имена в обращениях — модель иногда оставляет «Сергей, вы можете…»
const NAMES = /(^|[^а-яёА-ЯЁ])(Александр|Алексе|Ален|Алин|Алён|Анастаси|Андре|Анн|Антон|Артем|Артём|Борис|Вадим|Валентин|Валери|Васили|Виктор|Виктори|Витали|Владимир|Владислав|Вячеслав|Галин|Геннади|Георги|Глеб|Григори|Дарь|Денис|Дмитри|Евгени|Егор|Екатерин|Елен|Елизавет|Жанн|Иван|Игор|Иль|Ирин|Карин|Кирилл|Константин|Кристин|Ксени|Ларис|Леонид|Лиди|Любов|Людмил|Максим|Мари|Марин|Михаил|Надежд|Натали|Наталь|Никит|Никола|Оксан|Олег|Ольг|Павел|Петр|Полин|Пётр|Роман|Руслан|Светлан|Серге|Софь|Станислав|Степан|Татьян|Тимур|Ульян|Федор|Фёдор|Юли|Юри|Ярослав)[а-яё]{0,3}(?![а-яё])/;
const hasPII = (s: string) => PII.some((re) => re.test(s)) || SUMS_WORDS.test(s) || NAMES.test(s);

async function main() {
    const sql = postgres(process.env.DATABASE_URL || process.env.POSTGRES_URL!, { ssl: 'require', max: 3 });
    const outUnits: any[] = [];
    const state: Set<number> = new Set(fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : []);
    try {
        // 1) Звонки и заказы — простыми выборками, связка в памяти (база слабая по диску)
        const calls = await sql<Call[]>`
            SELECT event_id, transcript, started_at, duration_sec, from_number_normalized
            FROM raw_telphin_calls
            WHERE direction='incoming' AND transcript IS NOT NULL
              AND started_at > now() - (${MONTHS} || ' months')::interval
              AND length(transcript) > ${MIN_LEN}
              AND coalesce(is_answering_machine,false) = false`;
        const orders = await sql<{ number: string; created_at: Date; phone_tail7: string | null; additional_phone_tail7: string | null }[]>`
            SELECT number, created_at, phone_tail7, additional_phone_tail7 FROM orders
            WHERE created_at > now() - (${MONTHS + 1} || ' months')::interval`;
        const byTail = new Map<string, typeof orders>();
        for (const o of orders) for (const t of [o.phone_tail7, o.additional_phone_tail7]) {
            if (!t) continue;
            if (!byTail.has(t)) byTail.set(t, [] as any);
            byTail.get(t)!.push(o);
        }
        for (const c of calls) {
            const t7 = (c.from_number_normalized || '').replace(/\D/g, '').slice(-7);
            const st = +new Date(c.started_at);
            const hit = (byTail.get(t7) || []).filter((o) => +new Date(o.created_at) >= st - 3600e3 && +new Date(o.created_at) <= st + ORDER_WINDOW_MS)
                .sort((a, b) => +new Date(a.created_at) - +new Date(b.created_at))[0];
            c.order_number = hit?.number ?? null;
        }
        // Приоритет: со следующим заказом → длиннее разговор
        calls.sort((a, b) => (b.order_number ? 1 : 0) - (a.order_number ? 1 : 0) || b.transcript.length - a.transcript.length);
        let queue = calls.filter((c) => !state.has(Number(c.event_id))).slice(OFFSET);
        if (LIMIT) queue = queue.slice(0, LIMIT);
        console.log(`Входящих в окне: ${calls.length} (со следующим заказом: ${calls.filter((c) => c.order_number).length}); к разбору: ${queue.length}${DRY ? ' [DRY-RUN]' : ''}`);

        // 2) Уже принятые знания — для дедупа (все строки таблицы)
        const existing = await sql<{ embedding: string }[]>`SELECT embedding::text AS embedding FROM dialog_knowledge WHERE embedding IS NOT NULL`;
        const accepted: number[][] = existing.map((r) => JSON.parse(r.embedding));
        console.log(`Строк в базе для дедупа: ${accepted.length}\n`);

        const stat = { calls: 0, junk: 0, poor: 0, lowRole: 0, noUnits: 0, lowValue: 0, units: 0, dedup: 0, pii: 0, bad: 0, bot: 0, lawyer: 0 };
        const byDomain: Record<string, number> = {};
        const byStage: Record<string, number> = {};
        let stopped = false;

        for (let i = 0; i < queue.length && !stopped; i += CONCURRENCY) {
            const batch = queue.slice(i, i + CONCURRENCY);
            const results = await Promise.all(batch.map(async (c) => {
                try { return { c, res: await extract(c.transcript) }; }
                catch (e: any) { console.log(`  звонок ${c.event_id}: ОШИБКА ${e.message}`); return null; }
            }));

            for (const item of results) {
                if (!item) continue;
                const { c, res } = item;
                stat.calls++;
                state.add(Number(c.event_id));
                if (res.call_quality === 'junk') { stat.junk++; continue; }
                if (res.call_quality === 'poor') { stat.poor++; continue; }
                if (res.role_confidence === 'low') { stat.lowRole++; continue; }
                const units = (res.units || []).filter((u) => {
                    if (!u?.customer_utterance || !u?.manager_response) { stat.bad++; return false; }
                    if (u.customer_utterance.trim().length < 15) { stat.bad++; return false; }
                    if (Number(u.value ?? 2) < 2) { stat.lowValue++; return false; }
                    if (/^Менеджер\s/i.test(u.manager_response.trim())) { stat.bad++; return false; }
                    if (hasPII(u.customer_utterance) || hasPII(u.manager_response)) { stat.pii++; return false; }
                    return true;
                });
                if (!units.length) { stat.noUnits++; continue; }

                const callDispute = DISPUTE_DOMAINS.has(res.primary_domain);
                const embs = await embedMany(units.map((u) => u.customer_utterance));
                let idx = 0;
                for (let k = 0; k < units.length; k++) {
                    const u = units[k], emb = embs[k];
                    if (accepted.some((a) => dot(a, emb) > DEDUP)) { stat.dedup++; continue; }
                    accepted.push(emb);
                    const domain = normalizeDomain(u.domain, res.primary_domain);
                    const stage = u.stage && STAGES.has(u.stage) ? u.stage : null;
                    const botCanAnswer = BOT_DOMAINS.has(domain) && !callDispute;
                    const slug = `inbound:${c.event_id}:${idx++}`;
                    const outcome = c.order_number ? 'входящий звонок, в течение 3 дней создан заказ' : 'входящий звонок';
                    const metadata = {
                        source: 'inbound', stage, comment: u.comment ?? null, value: u.value ?? null, call_domain: res.primary_domain,
                        client_kind: res.client_kind ?? null, led_to_order: !!c.order_number, duration_sec: c.duration_sec,
                    };
                    outUnits.push({ slug, domain, type: u.type, bot_can_answer: botCanAnswer, situation: u.customer_utterance, response: u.manager_response, ...metadata });
                    if (!DRY) {
                        await sql`
                            INSERT INTO public.dialog_knowledge
                              (slug, domain, type, bot_can_answer, situation, response, outcome, source_call_id, source_order, tags, metadata, embedding)
                            VALUES (${slug}, ${domain}, ${u.type ?? null}, ${botCanAnswer}, ${u.customer_utterance}, ${u.manager_response},
                                    ${outcome}, ${c.event_id}, ${c.order_number ?? null},
                                    ${sql.array(['inbound', domain, stage ?? '', u.type ?? ''].filter(Boolean))},
                                    ${sql.json(metadata)}, ${'[' + emb.join(',') + ']'})
                            ON CONFLICT (slug) DO UPDATE SET
                              domain=EXCLUDED.domain, type=EXCLUDED.type, bot_can_answer=EXCLUDED.bot_can_answer,
                              situation=EXCLUDED.situation, response=EXCLUDED.response, outcome=EXCLUDED.outcome,
                              tags=EXCLUDED.tags, metadata=EXCLUDED.metadata, embedding=EXCLUDED.embedding,
                              version=public.dialog_knowledge.version+1, updated_at=now()
                            WHERE public.dialog_knowledge.slug LIKE 'inbound:%'`;
                    }
                    stat.units++;
                    byDomain[domain] = (byDomain[domain] || 0) + 1;
                    if (stage) byStage[stage] = (byStage[stage] || 0) + 1;
                    if (botCanAnswer) stat.bot++; else stat.lawyer++;
                }
            }
            if (!DRY) fs.writeFileSync(STATE, JSON.stringify([...state]));
            const done = Math.min(i + CONCURRENCY, queue.length);
            if (done % 40 === 0 || done === queue.length)
                console.log(`  ${done}/${queue.length} | юнитов ${stat.units} | дедуп ${stat.dedup} | $${cost().toFixed(3)}`);
            if (cost() >= BUDGET) { console.log(`\nСТОП: расход $${cost().toFixed(3)} достиг бюджета $${BUDGET}`); stopped = true; }
        }

        if (OUT) fs.writeFileSync(OUT, JSON.stringify(outUnits, null, 2));
        console.log('\n' + '─'.repeat(60));
        console.log('ГОТОВО', DRY ? '(DRY-RUN, в базу не писали)' : '');
        console.log('  статистика:', stat);
        console.log('  по доменам:', byDomain);
        console.log('  по этапам:', byStage);
        console.log(`  токены: вход ${usage.in}, выход ${usage.out}, эмбеддинги ${usage.emb}; стоимость $${cost().toFixed(4)}`);
    } finally {
        await sql.end();
    }
}

main().catch((e) => { console.error(e); process.exit(1); });

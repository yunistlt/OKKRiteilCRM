import { SALARY_TOOLS, executeSalaryTool, type SalaryToolContext } from '@/lib/salary/consultant-tools';
import { RATING_TOOLS, executeRatingTool } from '@/lib/okk-consultant-rating-tools';
import { ORDERS_TOOLS, executeOrdersTool } from '@/lib/okk-consultant-orders-tools';
import { ORDER_DOSSIER_TOOL, executeOrderDossierTool } from '@/lib/okk-consultant-order-dossier';
import { CLIENT_DOSSIER_TOOL, CLIENT_DOSSIER_TOOL_NAME, executeClientDossierTool } from '@/lib/okk-consultant-client-dossier';
// Те же инструменты кода, что у Тамары: снимок один, читателей двое —
// заводить Семёну собственный значило бы держать две разные правды о коде.
import { CODE_TOOLS, CODE_TOOL_NAMES, executeCodeTool } from '@/lib/shtab/tamara-code-tools';
import { GRADE_TOOLS, GRADE_TOOL_NAMES, executeGradeTool } from '@/lib/okk-consultant-grade-tools';
import { ASSISTANT_TOOLS, ASSISTANT_TOOL_NAMES, executeAssistantTool } from '@/lib/okk-consultant-assistant-tools';
// Письмо и звонок клиенту готовятся, но не отправляются: их подтверждает
// нажатием тот, кто просил (решение владельца 02.11.2026). Механизм уже
// работает у бота-РОПа — берём его же, а не заводим второй.
import {
    ASSISTANT_ACTION_TOOLS,
    ASSISTANT_ACTION_TOOL_NAMES,
    executeAssistantActionTool,
} from '@/lib/assistant/action-tools';
import { MY_DAY_TOOLS, MY_DAY_TOOL_NAMES, executeMyDayTool } from '@/lib/sales-rop/my-day-tools';
// Производство: что стояло в проданном изделии и какие есть запчасти (10.12.2026).
import { TSEH_TOOLS, TSEH_TOOL_NAMES, executeTsehConsultantTool } from '@/lib/okk-consultant-tseh-tools';

// Aggregates the consultant's analytical tools (OpenAI function calling):
// - calc: safe arithmetic (no eval) so the LLM never does mental math
// - orders tools: orders_aggregate (количество/сумма/средний чек заказов по статусу и периоду)
// - salary tools: get_my_salary / orders_to_reach / simulate_salary (any salary what-if)
// - rating tools: get_my_rating / how_to_improve_my_rating
// calc и orders_aggregate доступны всегда (orders сам ограничивает область по роли);
// salary/rating tools привязаны к менеджеру сессии.

export type ConsultantToolContext = SalaryToolContext & {
    userRole?: string;
    /** Кто просит: этим именем подписывается поставленная задача. */
    actorName?: string | null;
    actorUserId?: string | null;
};

// ── Safe arithmetic evaluator (recursive descent, no eval/Function) ──────────

const FUNCS: Record<string, (args: number[]) => number> = {
    min: (a) => Math.min(...a),
    max: (a) => Math.max(...a),
    abs: (a) => Math.abs(a[0]),
    round: (a) => (a.length > 1 ? Math.round(a[0] * 10 ** a[1]) / 10 ** a[1] : Math.round(a[0])),
    ceil: (a) => Math.ceil(a[0]),
    floor: (a) => Math.floor(a[0]),
    sqrt: (a) => Math.sqrt(a[0]),
    pow: (a) => Math.pow(a[0], a[1]),
};

function evalExpression(expr: string, variables: Record<string, number>): number {
    if (expr.length > 500) throw new Error('Слишком длинное выражение.');
    let pos = 0;
    const s = expr;

    const skipWs = () => { while (pos < s.length && /\s/.test(s[pos])) pos += 1; };
    const peek = () => { skipWs(); return s[pos]; };

    function parseExpr(): number {
        let value = parseTerm();
        for (;;) {
            const op = peek();
            if (op === '+') { pos += 1; value += parseTerm(); }
            else if (op === '-') { pos += 1; value -= parseTerm(); }
            else break;
        }
        return value;
    }
    function parseTerm(): number {
        let value = parseFactor();
        for (;;) {
            const op = peek();
            if (op === '*') { pos += 1; value *= parseFactor(); }
            else if (op === '/') { pos += 1; value /= parseFactor(); }
            else if (op === '%') { pos += 1; value %= parseFactor(); }
            else break;
        }
        return value;
    }
    function parseFactor(): number {
        const c = peek();
        if (c === '-') { pos += 1; return -parseFactor(); }
        if (c === '+') { pos += 1; return parseFactor(); }
        return parsePrimary();
    }
    function parsePrimary(): number {
        skipWs();
        const c = s[pos];
        if (c === '(') {
            pos += 1;
            const v = parseExpr();
            if (peek() !== ')') throw new Error('Ожидалась )');
            pos += 1;
            return v;
        }
        // number
        const numMatch = /^\d+(\.\d+)?/.exec(s.slice(pos));
        if (numMatch) { pos += numMatch[0].length; return Number(numMatch[0]); }
        // identifier (function call or variable)
        const idMatch = /^[a-zA-Zа-яёА-ЯЁ_][a-zA-Zа-яёА-ЯЁ0-9_]*/.exec(s.slice(pos));
        if (idMatch) {
            const name = idMatch[0];
            pos += name.length;
            if (peek() === '(') {
                pos += 1;
                const args: number[] = [];
                if (peek() !== ')') {
                    args.push(parseExpr());
                    while (peek() === ',') { pos += 1; args.push(parseExpr()); }
                }
                if (peek() !== ')') throw new Error('Ожидалась )');
                pos += 1;
                const fn = FUNCS[name];
                if (!fn) throw new Error(`Неизвестная функция: ${name}`);
                return fn(args);
            }
            if (name in variables && Number.isFinite(variables[name])) return variables[name];
            throw new Error(`Неизвестная переменная: ${name}`);
        }
        throw new Error(`Не разобрать выражение у позиции ${pos}`);
    }

    const result = parseExpr();
    skipWs();
    if (pos < s.length) throw new Error(`Лишние символы: «${s.slice(pos)}»`);
    if (!Number.isFinite(result)) throw new Error('Результат не число.');
    return result;
}

function executeCalc(args: any): any {
    const expression = String(args?.expression || '').trim();
    if (!expression) return { ok: false, error: 'Пустое выражение.' };
    const variables: Record<string, number> = {};
    if (args?.variables && typeof args.variables === 'object') {
        for (const [k, v] of Object.entries(args.variables)) {
            const n = Number(v);
            if (Number.isFinite(n)) variables[k] = n;
        }
    }
    try {
        const value = evalExpression(expression, variables);
        return { ok: true, expression, value: Math.round(value * 1e6) / 1e6 };
    } catch (e: any) {
        return { ok: false, error: e?.message || 'Ошибка вычисления.' };
    }
}

const CALC_TOOL = {
    type: 'function' as const,
    function: {
        name: 'calc',
        description: 'Безопасный калькулятор для произвольной арифметики (+ - * / %, скобки, min/max/round/ceil/floor/abs/sqrt/pow и переменные). Используй для любых числовых вычислений и сравнений, чтобы не считать в уме.',
        parameters: {
            type: 'object',
            properties: {
                expression: { type: 'string', description: 'Арифметическое выражение, напр. "41750 + 10*900" или "(a-b)/c".' },
                variables: { type: 'object', description: 'Опционально: значения переменных, напр. {"a": 100000, "b": 41750}.' },
            },
            required: ['expression'],
        },
    },
};

const SALARY_NAMES = new Set(SALARY_TOOLS.map((t) => t.function.name));
const RATING_NAMES = new Set(RATING_TOOLS.map((t) => t.function.name));
const ORDERS_NAMES = new Set(ORDERS_TOOLS.map((t) => t.function.name));

/** Набор инструментов для tool-loop. calc и orders_aggregate — всегда; зарплата/рейтинг — при наличии менеджера. */
export function buildConsultantTools(ctx: ConsultantToolContext) {
    // Два источника: наша база знает историю и звонки, CRM — сегодняшнее утро.
    // Код сервиса: «почему так считается» и «как работает эта кнопка» честно
    // отвечаются только по самому коду (решение владельца 02.11.2026).
    // RetailCRM из набора убрана 02.11.2026. Она была вторым источником, «что
    // происходит прямо сейчас», — но после отвязки 09.10.2026 это архив на
    // чтение, который больше не пополняется. Семён на вопрос про заказ 41989
    // отвечал по ней «ТД Карусель, Отложено, не оплачен», хотя у нас он в
    // производстве и оплачен. Один источник учёта — наша база.
    const tools: any[] = [CALC_TOOL, ...ORDERS_TOOLS, ORDER_DOSSIER_TOOL, CLIENT_DOSSIER_TOOL, ...CODE_TOOLS, ...GRADE_TOOLS, ...ASSISTANT_TOOLS, ...TSEH_TOOLS];

    // Разбор собственного дня по строкам. Любая цифра, названная человеку,
    // должна раскладываться до исходных данных: звонок с длительностью, заказ с
    // отметкой касания. Цифра, которую нельзя проверить, — это повод для спора,
    // а не для работы.
    if (ctx.retailCrmManagerId != null) tools.push(...MY_DAY_TOOLS);
    // Действовать можно только от имени менеджера: письмо уйдёт с его почты,
    // звонок поднимет его аппарат. Нет номера — нет и кнопки подтверждения.
    if (ctx.retailCrmManagerId != null) tools.push(...ASSISTANT_ACTION_TOOLS);
    if (ctx.retailCrmManagerId != null) {
        tools.push(...SALARY_TOOLS, ...RATING_TOOLS);
    }
    return tools;
}

export async function executeConsultantTool(name: string, args: any, ctx: ConsultantToolContext): Promise<any> {
    if (name === 'calc') return executeCalc(args);
    if (ORDERS_NAMES.has(name)) return executeOrdersTool(name, args, ctx);
    if (name === 'order_dossier') return executeOrderDossierTool(args);
    if (name === CLIENT_DOSSIER_TOOL_NAME) return executeClientDossierTool(args);
    if (CODE_TOOL_NAMES.has(name)) return executeCodeTool(name, args);
    if (GRADE_TOOL_NAMES.has(name)) return executeGradeTool(name, args, ctx);
    if (TSEH_TOOL_NAMES.has(name)) return executeTsehConsultantTool(name, args);
    if (ASSISTANT_TOOL_NAMES.has(name)) return executeAssistantTool(name, args, ctx);
    if (ASSISTANT_ACTION_TOOL_NAMES.includes(name)) {
        if (ctx.retailCrmManagerId == null) {
            return 'Действие готовить не от кого: у учётной записи нет номера менеджера.';
        }
        return executeAssistantActionTool(name, args, { managerId: Number(ctx.retailCrmManagerId) });
    }
    if (MY_DAY_TOOL_NAMES.has(name)) return executeMyDayTool(name, args, ctx.retailCrmManagerId ?? null);
    if (SALARY_NAMES.has(name)) return executeSalaryTool(name, args, ctx);
    if (RATING_NAMES.has(name)) return executeRatingTool(name, args, ctx);
    return { available: false, reason: `Неизвестный инструмент: ${name}` };
}

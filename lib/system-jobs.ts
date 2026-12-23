import { supabase } from '@/utils/supabase';
import { isOpenAIConfigured } from '@/utils/openai';
import {
  getDefaultRealtimePipelineEnabled,
  isRealtimePipelineEnabled,
} from '@/lib/realtime-pipeline';

export type SystemJobStatus = 'queued' | 'processing' | 'completed' | 'failed' | 'dead_letter';

export type SystemJobType =
  | 'retailcrm_order_delta_pull'
  | 'retailcrm_history_delta_pull'
  | 'retailcrm_order_upsert'
  | 'retailcrm_order_context_refresh'
  | 'telphin_call_upsert'
  | 'call_match'
  | 'call_transcription'
  | 'call_semantic_rules'
  | 'order_insight_refresh'
  | 'order_score_refresh'
  | 'manager_aggregate_refresh'
  | 'nightly_reconciliation'
  | 'legal_contract_analyze'
  | 'legal_contract_scan'
  | 'legal_enforcement_parse'
  | 'telphin_callback'
  | 'salary_estimate_classify'
  | 'email_sent_append'
  | 'email_scheduled_send'
  | 'vasilisa_letter'
  | 'dev_letter'
  | 'order_delegate';

/**
 * Классификация заказа по диалогу: смета ли это (запрос цены под бюджет далёкого
 * будущего). Вердикт нужен правилу конверсии для заказов, где смета опознана
 * только по тексту комментария. Идемпотентность — по заказу: перерасчёт одного и
 * того же заказа смысла не имеет, пока не появились новые звонки.
 */
export async function enqueueSalaryEstimateClassifyJob(orderId: number, source: string) {
  return safeEnqueueSystemJob({
    jobType: 'salary_estimate_classify',
    payload: { order_id: orderId, source },
    priority: 80, // ниже оперативных: на расчёт ЗП влияет к концу месяца, не сейчас
    idempotencyKey: `salary_estimate_classify:${orderId}`,
    maxAttempts: 3,
  });
}

// Enqueue job для асинхронного анализа контракта
export async function enqueueLegalContractAnalyzeJob(reviewId: number) {
  return enqueueSystemJob({
    jobType: 'legal_contract_analyze',
    payload: { review_id: reviewId },
    priority: 60,
    idempotencyKey: `legal_contract_analyze:${reviewId}`,
    maxAttempts: 3,
  });
}
// Enqueue job разбора документов исполнительного производства (ФССП).
// Идемпотентность по карточке: разбираем карточку целиком, а не файл по файлу.
export async function enqueueLegalEnforcementParseJob(caseId: number) {
  return enqueueSystemJob({
    jobType: 'legal_enforcement_parse',
    payload: { case_id: caseId },
    priority: 60,
    idempotencyKey: `legal_enforcement_parse:${caseId}`,
    maxAttempts: 3,
  });
}

// Enqueue job для антивирусной проверки контракта
export async function enqueueLegalContractScanJob(reviewId: number) {
  return enqueueSystemJob({
    jobType: 'legal_contract_scan',
    payload: { review_id: reviewId },
    priority: 50,
    idempotencyKey: `legal_contract_scan:${reviewId}`,
    maxAttempts: 3,
  });
}

// Enqueue job для автоматического обратного звонка Телфин
export async function enqueueTelphinCallbackJob(params: {
  visitorId: string;
  phone: string;
  sessionId: string;
}) {
  return enqueueSystemJob({
    jobType: 'telphin_callback',
    payload: params,
    priority: 15, // Высокий приоритет
    idempotencyKey: `telphin_callback:${params.phone}:${params.visitorId}`,
    maxAttempts: 20, // Много попыток для дозвона менеджерам
  });
}

export type SystemJobRetryKind = 'dependency_wait' | 'rate_limit' | 'network' | 'ai' | 'generic';

export interface EnqueueSystemJobInput {
  jobType: SystemJobType;
  payload?: Record<string, any>;
  priority?: number;
  idempotencyKey?: string;
  maxAttempts?: number;
  availableAt?: string;
  parentJobId?: number | null;
}

const AI_DEPENDENT_JOB_TYPES = new Set<SystemJobType>([
  'call_transcription',
  'call_semantic_rules',
  'order_insight_refresh',
  'salary_estimate_classify',
]);

function isMissingRelationError(error: any) {
  return (
    error?.code === '42P01' ||
    error?.message?.includes('system_jobs') ||
    error?.message?.includes('relation')
  );
}

export function isSystemJobsPipelineEnabled() {
  return getDefaultRealtimePipelineEnabled();
}

export async function isSystemJobsPipelineRuntimeEnabled() {
  return isRealtimePipelineEnabled();
}

export async function enqueueSystemJob(input: EnqueueSystemJobInput) {
  if (AI_DEPENDENT_JOB_TYPES.has(input.jobType) && !isOpenAIConfigured()) {
    console.warn(`[SystemJobs] Skipping ${input.jobType} enqueue because OpenAI is unavailable.`);
    return null;
  }

  const insertPayload = {
    job_type: input.jobType,
    payload: input.payload || {},
    priority: input.priority ?? 100,
    idempotency_key: input.idempotencyKey || null,
    max_attempts: input.maxAttempts ?? 5,
    available_at: input.availableAt || new Date().toISOString(),
    parent_job_id: input.parentJobId ?? null,
  };

  if (input.idempotencyKey) {
    const { data, error } = await supabase
      .from('system_jobs')
      .upsert(insertPayload, { onConflict: 'idempotency_key' })
      .select()
      .single();

    if (error) throw error;
    return data;
  }

  const { data, error } = await supabase
    .from('system_jobs')
    .insert(insertPayload)
    .select()
    .single();

  if (error) throw error;
  return data;
}

export async function safeEnqueueSystemJob(input: EnqueueSystemJobInput) {
  if (!(await isSystemJobsPipelineRuntimeEnabled())) {
    return null;
  }

  try {
    return await enqueueSystemJob(input);
  } catch (error: any) {
    if (isMissingRelationError(error)) {
      console.warn('[SystemJobs] system_jobs is not ready yet, skipping enqueue.');
      return null;
    }

    throw error;
  }
}

function buildTimeBucket(windowSeconds: number, now: Date = new Date()) {
  return Math.floor(now.getTime() / (windowSeconds * 1000));
}

function buildOrderRefreshIdempotencyKey(params: {
  jobType: 'order_score_refresh' | 'order_insight_refresh';
  orderId: number | string;
  windowSeconds?: number;
}) {
  const windowSeconds = params.windowSeconds ?? 30;
  const bucket = buildTimeBucket(windowSeconds);
  return `${params.jobType}:${params.orderId}:bucket:${bucket}`;
}

interface EnqueueOrderRefreshJobInput {
  jobType: 'order_score_refresh' | 'order_insight_refresh';
  orderId: number | string;
  source: string;
  priority?: number;
  windowSeconds?: number;
  payload?: Record<string, any>;
  maxAttempts?: number;
  parentJobId?: number | null;
}

function buildOrderRefreshJobInput(input: EnqueueOrderRefreshJobInput): EnqueueSystemJobInput {
  return {
    jobType: input.jobType,
    payload: {
      ...(input.payload || {}),
      order_id: input.orderId,
      source: input.source,
    },
    priority: input.priority ?? 25,
    idempotencyKey: buildOrderRefreshIdempotencyKey({
      jobType: input.jobType,
      orderId: input.orderId,
      windowSeconds: input.windowSeconds,
    }),
    maxAttempts: input.maxAttempts ?? 5,
    parentJobId: input.parentJobId ?? null,
  };
}

/**
 * Сводка по заказу (Анна) перечитывает заказ целиком: все звонки и письма на
 * момент запуска. Поэтому, пока работа по заказу ещё ждёт в очереди, вторая
 * ничего не добавит — её не ставим. 11.12.2026 распознавание старых звонков
 * поставило 785 работ на 401 заказ, и очередь стояла неделю.
 * Работу, которую исполнитель уже взял, не считаем: новый звонок после её
 * старта должен попасть в следующую сводку.
 */
const ONE_QUEUED_JOB_PER_ORDER: ReadonlySet<SystemJobType> = new Set<SystemJobType>(['order_insight_refresh']);

async function findQueuedOrderJob(jobType: SystemJobType, orderId: number | string) {
  const { data, error } = await supabase
    .from('system_jobs')
    .select('*')
    .eq('job_type', jobType)
    .eq('status', 'queued')
    .eq('payload->>order_id', String(orderId))
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data;
}

export async function enqueueOrderRefreshJob(input: EnqueueOrderRefreshJobInput) {
  if (ONE_QUEUED_JOB_PER_ORDER.has(input.jobType)) {
    const waiting = await findQueuedOrderJob(input.jobType, input.orderId);
    if (waiting) return waiting;
  }
  return enqueueSystemJob(buildOrderRefreshJobInput(input));
}

export async function safeEnqueueOrderRefreshJob(input: EnqueueOrderRefreshJobInput) {
  if (ONE_QUEUED_JOB_PER_ORDER.has(input.jobType)) {
    try {
      const waiting = await findQueuedOrderJob(input.jobType, input.orderId);
      if (waiting) return waiting;
    } catch (error: any) {
      // Проверка повтора не должна ронять постановку: лишняя работа лучше потерянной.
      console.warn(`[SystemJobs] Queued-job lookup failed for ${input.jobType}:${input.orderId}:`, error?.message);
    }
  }
  return safeEnqueueSystemJob(buildOrderRefreshJobInput(input));
}

interface EnqueueOrderContextRefreshJobInput {
  orderId: number | string;
  source: string;
  priority?: number;
  windowSeconds?: number;
  payload?: Record<string, any>;
  maxAttempts?: number;
  parentJobId?: number | null;
}

function buildOrderContextRefreshJobInput(input: EnqueueOrderContextRefreshJobInput): EnqueueSystemJobInput {
  return {
    jobType: 'retailcrm_order_context_refresh',
    payload: {
      ...(input.payload || {}),
      order_id: input.orderId,
      source: input.source,
    },
    priority: input.priority ?? 22,
    idempotencyKey: `retailcrm_order_context_refresh:${input.orderId}:bucket:${buildTimeBucket(input.windowSeconds ?? 30)}`,
    maxAttempts: input.maxAttempts ?? 5,
    parentJobId: input.parentJobId ?? null,
  };
}

export async function enqueueOrderContextRefreshJob(input: EnqueueOrderContextRefreshJobInput) {
  return enqueueSystemJob(buildOrderContextRefreshJobInput(input));
}

export async function safeEnqueueOrderContextRefreshJob(input: EnqueueOrderContextRefreshJobInput) {
  return safeEnqueueSystemJob(buildOrderContextRefreshJobInput(input));
}

interface EnqueueCallSemanticRulesJobInput {
  callId: string;
  source: string;
  priority?: number;
  payload?: Record<string, any>;
  maxAttempts?: number;
  parentJobId?: number | null;
}

function buildCallSemanticRulesJobInput(input: EnqueueCallSemanticRulesJobInput): EnqueueSystemJobInput {
  return {
    jobType: 'call_semantic_rules',
    payload: {
      ...(input.payload || {}),
      telphin_call_id: input.callId,
      source: input.source,
    },
    priority: input.priority ?? 20,
    idempotencyKey: `call_semantic_rules:${input.callId}`,
    maxAttempts: input.maxAttempts ?? 5,
    parentJobId: input.parentJobId ?? null,
  };
}

export async function enqueueCallSemanticRulesJob(input: EnqueueCallSemanticRulesJobInput) {
  return enqueueSystemJob(buildCallSemanticRulesJobInput(input));
}

export async function safeEnqueueCallSemanticRulesJob(input: EnqueueCallSemanticRulesJobInput) {
  return safeEnqueueSystemJob(buildCallSemanticRulesJobInput(input));
}

interface CalculateCallTranscriptionPriorityInput {
  startedAt?: string | null;
  hasWorkingOrderMatch?: boolean;
}

export function calculateCallTranscriptionPriority(input: CalculateCallTranscriptionPriorityInput) {
  const startedAt = input.startedAt ? new Date(input.startedAt) : null;
  const ageMinutes = startedAt ? (Date.now() - startedAt.getTime()) / 60000 : null;

  let priority = 18;

  if (ageMinutes !== null) {
    if (ageMinutes <= 15) priority = 6;
    else if (ageMinutes <= 60) priority = 8;
    else if (ageMinutes <= 6 * 60) priority = 12;
  }

  if (input.hasWorkingOrderMatch) {
    priority = Math.max(1, priority - 4);
  }

  return priority;
}

interface EnqueueCallTranscriptionJobInput {
  callId: string;
  recordingUrl: string;
  source: string;
  startedAt?: string | null;
  hasWorkingOrderMatch?: boolean;
  priority?: number;
  payload?: Record<string, any>;
  maxAttempts?: number;
  parentJobId?: number | null;
}

function buildCallTranscriptionJobInput(input: EnqueueCallTranscriptionJobInput): EnqueueSystemJobInput {
  return {
    jobType: 'call_transcription',
    payload: {
      ...(input.payload || {}),
      telphin_call_id: input.callId,
      source: input.source,
      recording_url: input.recordingUrl,
    },
    priority: input.priority ?? calculateCallTranscriptionPriority({
      startedAt: input.startedAt,
      hasWorkingOrderMatch: input.hasWorkingOrderMatch,
    }),
    idempotencyKey: `call_transcription:${input.callId}`,
    maxAttempts: input.maxAttempts ?? 5,
    parentJobId: input.parentJobId ?? null,
  };
}

export async function enqueueCallTranscriptionJob(input: EnqueueCallTranscriptionJobInput) {
  return enqueueSystemJob(buildCallTranscriptionJobInput(input));
}

export async function safeEnqueueCallTranscriptionJob(input: EnqueueCallTranscriptionJobInput) {
  return safeEnqueueSystemJob(buildCallTranscriptionJobInput(input));
}

function buildManagerAggregateRefreshIdempotencyKey(params: {
  managerId: number | string;
  windowSeconds?: number;
}) {
  const windowSeconds = params.windowSeconds ?? 60;
  const bucket = buildTimeBucket(windowSeconds);
  return `manager_aggregate_refresh:${params.managerId}:bucket:${bucket}`;
}

interface EnqueueManagerAggregateRefreshJobInput {
  managerId: number | string;
  source: string;
  priority?: number;
  windowSeconds?: number;
  payload?: Record<string, any>;
  maxAttempts?: number;
  parentJobId?: number | null;
}

function buildManagerAggregateRefreshJobInput(input: EnqueueManagerAggregateRefreshJobInput): EnqueueSystemJobInput {
  return {
    jobType: 'manager_aggregate_refresh',
    payload: {
      ...(input.payload || {}),
      manager_id: input.managerId,
      source: input.source,
    },
    priority: input.priority ?? 40,
    idempotencyKey: buildManagerAggregateRefreshIdempotencyKey({
      managerId: input.managerId,
      windowSeconds: input.windowSeconds,
    }),
    maxAttempts: input.maxAttempts ?? 5,
    parentJobId: input.parentJobId ?? null,
  };
}

/**
 * Работает ли ещё этот менеджер.
 *
 * Пересчитывать показатели уволенного незачем: его цифры никто не увидит ни в
 * планах, ни в отчётах, ни в зарплате. 16.10.2026 в очереди висело 323 таких
 * задания на Хапилову, уволенную два месяца назад, — почти половина всей
 * очереди. Ставил их пересчёт баллов: за уволенной осталось 323 заказа, и
 * каждый просил обновить её статистику.
 *
 * Закон проекта: работаем только с активными сущностями.
 */
async function isManagerActive(managerId: number | string): Promise<boolean> {
  const id = Number(managerId);
  if (!Number.isFinite(id) || id <= 0) return false;

  const { data, error } = await supabase
    .from('managers')
    .select('active')
    .eq('id', id)
    .maybeSingle();

  // Менеджера нет в справочнике или база не ответила — не выдумываем за неё,
  // работу не ставим: лишний пересчёт дороже пропущенного.
  if (error || !data) return false;
  return (data as any).active === true;
}

export async function enqueueManagerAggregateRefreshJob(input: EnqueueManagerAggregateRefreshJobInput) {
  if (!(await isManagerActive(input.managerId))) {
    console.warn(`[SystemJobs] Пересчёт показателей пропущен: менеджер ${input.managerId} не работает.`);
    return null;
  }
  return enqueueSystemJob(buildManagerAggregateRefreshJobInput(input));
}

export async function safeEnqueueManagerAggregateRefreshJob(input: EnqueueManagerAggregateRefreshJobInput) {
  if (!(await isManagerActive(input.managerId))) {
    console.warn(`[SystemJobs] Пересчёт показателей пропущен: менеджер ${input.managerId} не работает.`);
    return null;
  }
  return safeEnqueueSystemJob(buildManagerAggregateRefreshJobInput(input));
}

export async function claimSystemJobs(params: {
  workerId: string;
  jobTypes?: SystemJobType[];
  limit?: number;
  lockSeconds?: number;
  maxProcessing?: number | null;
  concurrencyKey?: string | null;
}) {
  const { data, error } = await supabase.rpc('claim_system_jobs', {
    p_worker_id: params.workerId,
    p_job_types: params.jobTypes || null,
    p_limit: params.limit ?? 10,
    p_lock_seconds: params.lockSeconds ?? 300,
    p_max_processing: params.maxProcessing ?? null,
    p_concurrency_key: params.concurrencyKey ?? null,
  });

  if (error) throw error;
  return data || [];
}

export async function completeSystemJob(jobId: number, result?: Record<string, any> | null) {
  const { data, error } = await supabase.rpc('complete_system_job', {
    p_job_id: jobId,
    p_result: result || null,
  });

  if (error) throw error;
  return data;
}

export async function failSystemJob(jobId: number, errorMessage: string, retryDelaySeconds: number = 60) {
  const { data, error } = await supabase.rpc('fail_system_job', {
    p_job_id: jobId,
    p_error: errorMessage,
    p_retry_delay_seconds: retryDelaySeconds,
  });

  if (error) throw error;
  return data;
}

function getBackoffDelay(attempts: number, delays: number[]) {
  const normalizedAttempts = Math.max(1, attempts || 1);
  const index = Math.min(normalizedAttempts - 1, delays.length - 1);
  return delays[index];
}

export function classifySystemJobRetryKind(errorMessage?: string | null): SystemJobRetryKind {
  const lower = String(errorMessage || '').toLowerCase();

  if (
    lower.includes('not ready') ||
    lower.includes('waiting_') ||
    lower.includes('try again later')
  ) {
    return 'dependency_wait';
  }

  if (
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    return 'rate_limit';
  }

  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('5xx') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('500') ||
    lower.includes('upstream') ||
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('socket') ||
    lower.includes('econnreset') ||
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('audio download failed')
  ) {
    return 'network';
  }

  if (
    lower.includes('openai') ||
    lower.includes('whisper') ||
    lower.includes('gpt-') ||
    lower.includes('insight model') ||
    lower.includes('ai ') ||
    lower.includes('ai-')
  ) {
    return 'ai';
  }

  return 'generic';
}

export function getAdaptiveSystemJobRetry(params: {
  attempts: number;
  errorMessage?: string | null;
  profile?: 'fast' | 'slow';
}) {
  const retryKind = classifySystemJobRetryKind(params.errorMessage);
  const profile = params.profile || 'fast';
  const genericDelays = profile === 'slow' ? [60, 180, 600, 1800] : [30, 120, 300, 900];

  const retryDelaySeconds = retryKind === 'dependency_wait'
    ? getBackoffDelay(params.attempts, profile === 'slow' ? [45, 90, 180, 300] : [15, 45, 90, 180])
    : retryKind === 'rate_limit'
      ? getBackoffDelay(params.attempts, profile === 'slow' ? [180, 600, 1800, 3600] : [120, 300, 900, 1800])
      : retryKind === 'network'
        ? getBackoffDelay(params.attempts, profile === 'slow' ? [120, 300, 900, 1800] : [60, 180, 600, 1200])
        : retryKind === 'ai'
          ? getBackoffDelay(params.attempts, profile === 'slow' ? [180, 600, 1800, 3600] : [90, 300, 900, 1800])
          : getBackoffDelay(params.attempts, genericDelays);

  return {
    retryKind,
    retryDelaySeconds,
  };
}

export async function requeueExpiredSystemJobs() {
  const { data, error } = await supabase.rpc('requeue_expired_system_jobs');

  if (error) throw error;
  return data;
}
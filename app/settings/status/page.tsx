'use client';

import React, { useEffect, useState } from 'react';
import { useAsyncAction } from '@/components/ui/useAsyncAction';

// --- Types ---

interface SyncServiceStatus {
    service: string;
    cursor: string;
    last_run: string | null;
    status: 'ok' | 'warning' | 'error';
    details: string;
    reason?: string | null;
}

interface OpenAIStatus {
    status: 'ok' | 'error' | 'loading';
    message: string;
    code?: string;
    reason?: string;
    key_preview?: string;
    models?: {
        total: number;
        fast: string;
        has_fast: boolean;
        accurate: string;
        has_accurate: boolean;
        has_whisper: boolean;
    };
    billing_url?: string;
}

interface DbStats {
    workingOrders: number;
    matchedCalls: number;
    transcribedCalls: number;
    queuedCalls: number;
    processingCalls: number;
    failedCalls: number;
    skippedCalls: number;
    trends?: {
        matches: number[];
        transcriptions: number[];
        evaluations: number[];
    };
}

interface TranscriptionDetailItem {
    id: string;
    date: string;
    duration: number;
    transcription_status?: string | null;
    order: {
        number?: string | null;
    } | null;
    transcript_preview?: string | null;
}

interface TranscriptionDetails {
    queue: TranscriptionDetailItem[];
    processing: TranscriptionDetailItem[];
    completed: TranscriptionDetailItem[];
}

interface RuleItem {
    name: string;
    is_active: boolean;
}

interface ThroughputMetric {
    role: string;
    label: string;
    table: string;
    '15m': number;
    '1h': number;
    '4h': number;
    last_activity: string | null;
}

interface LatencyDistribution {
    p50Seconds: number | null;
    p95Seconds: number | null;
    sampleSize: number;
}

interface QueueStageSnapshot {
    service: string;
    status: 'ok' | 'warning' | 'error';
    queued: number;
    processing: number;
    processingLimit: number | null;
    deadLetter: number;
    oldestQueuedSeconds: number | null;
    lastErrorSnippet: string | null;
    lastErrorAt: string | null;
}

interface RealtimePipelineSnapshot {
    summary: {
        queuedTotal: number;
        processingTotal: number;
        deadLetterTotal: number;
        oldestQueuedMinutes: number | null;
    };
    hotspotSummary: {
        queue: QueueStageSnapshot | null;
        dominantRetryCause: {
            kind: 'dependency_wait' | 'rate_limit' | 'network' | 'ai' | 'generic';
            count: number;
        } | null;
        operatorMessage: string | null;
    };
    metrics: {
        retailcrmCursorLagSeconds: number | null;
        retailcrmHistoryCursorLagSeconds: number | null;
        transcriptionQueueOldestSeconds: number | null;
        semanticRulesQueueOldestSeconds: number | null;
        managerAggregateQueueOldestSeconds: number | null;
        scoreQueueOldestSeconds: number | null;
        insightQueueOldestSeconds: number | null;
        recordingReadyToTranscriptLatency: LatencyDistribution;
        orderEventToScoreLatency: LatencyDistribution;
        transcriptionLatency: LatencyDistribution;
        semanticRulesLatency: LatencyDistribution;
        scoreRefreshLatency: LatencyDistribution;
        managerAggregateLatency: LatencyDistribution;
        scoreToAggregateLatency: LatencyDistribution;
        callMatchToAggregateLatency: LatencyDistribution;
        recovery: {
            completedLast24h: number;
            retryAttemptsLast24h: number;
            retriedJobsLast24h: number;
            deadLettersLast24h: number;
            retryBacklogByKind: {
                dependency_wait: number;
                rate_limit: number;
                network: number;
                ai: number;
                generic: number;
            };
        };
    };
    queueStages: {
        retailcrmDelta: QueueStageSnapshot;
        retailcrmHistory: QueueStageSnapshot;
        orderContext: QueueStageSnapshot;
        callMatch: QueueStageSnapshot;
        transcription: QueueStageSnapshot;
        semanticRules: QueueStageSnapshot;
        scoreRefresh: QueueStageSnapshot;
        managerAggregate: QueueStageSnapshot;
        insightRefresh: QueueStageSnapshot;
    };
    sla: {
        targets: {
            orderFreshnessSeconds: number;
            transcriptionReadySeconds: number;
            scoreRefreshSeconds: number;
        };
        indicators: {
            orderFreshnessSeconds: number | null;
            orderFreshnessStatus: 'ok' | 'warning' | 'error';
            transcriptionReadyP95Seconds: number | null;
            transcriptionReadyStatus: 'ok' | 'warning' | 'error';
            scoreRefreshP95Seconds: number | null;
            scoreRefreshStatus: 'ok' | 'warning' | 'error';
        };
    };
}

interface TelphinLegacyShutdownReadiness {
    status: 'ok' | 'warning' | 'error';
    phase: 'ready' | 'blocked' | 'already_disabled';
    ready_for_disable: boolean;
    already_disabled: boolean;
    direct_application_readers_detected: boolean;
    direct_application_readers_note: string;
    latest_canonical_call_at: string | null;
    has_recent_canonical_call_activity: boolean;
    blockers: string[];
    degraded_signals: string[];
    reasons: string[];
}

type RealtimePipelineOverride = 'inherit' | 'enabled' | 'disabled';
type TelphinLegacyCompatOverride = 'inherit' | 'enabled' | 'disabled';

export default function SystemStatusPage() {
    // Мгновенный отклик на клик (golds/GOLD_DESIGN_UX.md §2)
    const { run, isPending } = useAsyncAction();
    // --- State: Sync Monitor ---
    const [syncStatuses, setSyncStatuses] = useState<SyncServiceStatus[]>([]);
    const [allRules, setAllRules] = useState<RuleItem[]>([]);
    const [loadingSync, setLoadingSync] = useState(true);
    const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
    const [lastRunError, setLastRunError] = useState<{ service: string, error: string } | null>(null);

    // --- State: Legacy Stats (DB & OpenAI) ---
    const [openai, setOpenai] = useState<OpenAIStatus>({ status: 'loading', message: 'Проверка...' });
    const [dbStats, setDbStats] = useState<DbStats | null>(null);
    const [loadingStats, setLoadingStats] = useState(true);

    // --- State: Settings & AI ---
    const [minDuration, setMinDuration] = useState(15);
    const [realtimePipelineOverride, setRealtimePipelineOverride] = useState<RealtimePipelineOverride>('inherit');
    const [realtimePipelineEffectiveEnabled, setRealtimePipelineEffectiveEnabled] = useState(false);
    const [realtimePipelineDefaultEnabled, setRealtimePipelineDefaultEnabled] = useState(false);
    const [telphinLegacyCompatOverride, setTelphinLegacyCompatOverride] = useState<TelphinLegacyCompatOverride>('inherit');
    const [telphinLegacyCompatEffectiveEnabled, setTelphinLegacyCompatEffectiveEnabled] = useState(true);
    const [telphinLegacyCompatDefaultEnabled, setTelphinLegacyCompatDefaultEnabled] = useState(true);
    const [telphinLegacyShutdownReadiness, setTelphinLegacyShutdownReadiness] = useState<TelphinLegacyShutdownReadiness | null>(null);
    const [insightLogs, setInsightLogs] = useState<any[]>([]);
    const [throughput, setThroughput] = useState<ThroughputMetric[]>([]);
    const [savingSettings, setSavingSettings] = useState(false);
    const [refreshingPriorities, setRefreshingPriorities] = useState(false);
    const [loadingThroughput, setLoadingThroughput] = useState(true);
    const [pipelineMetrics, setPipelineMetrics] = useState<RealtimePipelineSnapshot | null>(null);

    // --- Fetchers ---

    const fetchSyncStatus = async () => {
        setLoadingSync(true);
        try {
            const res = await fetch('/api/settings/system-status');
            const data = await res.json();

            if (data.dashboard) {
                setSyncStatuses(data.dashboard);
            }
            if (data.all_rules) {
                setAllRules(data.all_rules);
            }
            if (data.settings && data.settings.transcription_min_duration) {
                setMinDuration(data.settings.transcription_min_duration);
            }
            if (data.settings) {
                setRealtimePipelineOverride((data.settings.realtime_pipeline_override || 'inherit') as RealtimePipelineOverride);
                setRealtimePipelineEffectiveEnabled(Boolean(data.settings.realtime_pipeline_effective_enabled));
                setRealtimePipelineDefaultEnabled(Boolean(data.settings.realtime_pipeline_default_enabled));
                setTelphinLegacyCompatOverride((data.settings.telphin_legacy_compat_override || 'inherit') as TelphinLegacyCompatOverride);
                setTelphinLegacyCompatEffectiveEnabled(Boolean(data.settings.telphin_legacy_compat_effective_enabled));
                setTelphinLegacyCompatDefaultEnabled(Boolean(data.settings.telphin_legacy_compat_default_enabled));
                setTelphinLegacyShutdownReadiness((data.settings.telphin_legacy_shutdown_readiness || null) as TelphinLegacyShutdownReadiness | null);
            }
            if (data.insight_logs) {
                setInsightLogs(data.insight_logs);
            }
            if (data.pipeline_metrics) {
                setPipelineMetrics(data.pipeline_metrics);
            }
            setLastUpdated(new Date());

        } catch (e) {
            console.error('Failed to fetch sync status', e);
        } finally {
            setLoadingSync(false);
        }
    };

    const checkOpenAI = async () => {
        setOpenai(prev => ({ ...prev, status: 'loading', message: 'Проверяем...' }));
        try {
            const res = await fetch('/api/debug/openai/status');
            const data = await res.json();
            setOpenai(data);
        } catch (e) {
            setOpenai({ status: 'error', message: 'Ошибка сети при проверке' });
        }
    };

    const fetchDbStats = async () => {
        setLoadingStats(true);
        try {
            const res = await fetch('/api/system/stats');
            const json = await res.json();
            if (json.ok) {
                console.log('Fetched Stats:', json.stats);
                setDbStats(json.stats);
            }
        } catch (e) {
            console.error(e);
        } finally {
            setLoadingStats(false);
        }
    };

    const fetchThroughput = async () => {
        setLoadingThroughput(true);
        try {
            const res = await fetch('/api/system/activity');
            const data = await res.json();
            if (data.ok) {
                setThroughput(data.throughput);
            }
        } catch (e) {
            console.error('Failed to fetch throughput', e);
        } finally {
            setLoadingThroughput(false);
        }
    };

    // --- Components ---

    const MiniChart = ({ data, color, label }: { data: number[], color: string, label: string }) => {
        const max = Math.max(...data, 1);
        const points = data.map((v, i) => `${(i / 23) * 100},${100 - (v / max) * 100}`).join(' ');

        return (
            <div className="bg-white rounded-xl border border-gray-100 p-4 shadow-sm hover:shadow-md transition-shadow group overflow-hidden relative">
                <div className="absolute top-0 right-0 p-2 opacity-10 group-hover:opacity-20 transition-opacity">
                    <div className="text-2xl">📊</div>
                </div>
                <div className="flex justify-between items-end mb-3 relative z-10">
                    <div className="flex-1">
                        <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest leading-tight mb-1">{label}</div>
                        <div className="text-2xl font-black text-gray-900 leading-none">
                            {data[data.length - 1]} <span className="text-[11px] text-gray-400 font-bold ml-1">ЗА ЧАС</span>
                        </div>
                    </div>
                </div>
                <div className="h-16 w-full mt-2 relative">
                    <svg viewBox="0 0 100 100" className="w-full h-full" preserveAspectRatio="none">
                        <defs>
                            <linearGradient id={`grad-${label.substring(0, 5)}`} x1="0%" y1="0%" x2="0%" y2="100%">
                                <stop offset="0%" stopColor={color.replace('text-', '')} stopOpacity="0.4" />
                                <stop offset="100%" stopColor={color.replace('text-', '')} stopOpacity="0" />
                            </linearGradient>
                        </defs>
                        <polyline
                            fill="none"
                            stroke={color.includes('blue') ? '#2563eb' : color.includes('purple') ? '#a855f7' : '#10b981'}
                            strokeWidth="4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            points={points}
                            className="drop-shadow-sm"
                        />
                        <polygon
                            fill={`url(#grad-${label.substring(0, 5)})`}
                            points={`0,100 ${points} 100,100`}
                        />
                    </svg>
                </div>
            </div>
        );
    };

    // --- Actions ---

    const refreshPriorities = async () => {
        setRefreshingPriorities(true);
        try {
            const res = await fetch('/api/settings/system-status/run', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ serviceName: 'Priorities Refresh' })
            });
            const data = await res.json();
            if (data.ok) {
                if (data.status === 'skipped') {
                    alert(data.reason || 'Bulk priorities refresh was skipped.');
                } else {
                    alert(`Анализ завершен: обработано ${data.count || 0} заказов.`);
                }
                fetchDbStats();
            } else {
                alert('Ошибка анализа: ' + data.error);
            }
        } catch (e: any) {
            console.error(e);
            alert('Ошибка сети при анализе');
        } finally {
            setRefreshingPriorities(false);
        }
    };

    const runService = async (serviceName: string) => {
        setLastRunError(null);
        setSyncStatuses(prev => prev.map(s =>
            s.service === serviceName ? { ...s, details: 'Запуск...', status: 'warning' } : s
        ));

        try {
            const res = await fetch('/api/settings/system-status/run', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ serviceName })
            });
            if (!res.ok) {
                const errorText = await res.text();
                setLastRunError({ service: serviceName, error: errorText || res.statusText });
            }
            // Wait a sec then refresh status
            setTimeout(fetchSyncStatus, 2000);
        } catch (e: any) {
            console.error('Run failed', e);
            setLastRunError({ service: serviceName, error: e.message || 'Unknown network error' });
            fetchSyncStatus();
        }
    };

    const saveSettings = async () => {
        setSavingSettings(true);
        try {
            const settingsRequests = [
                fetch('/api/settings/system-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ key: 'transcription_min_duration', value: minDuration })
                }),
                fetch('/api/settings/system-status', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ key: 'realtime_pipeline_override', value: realtimePipelineOverride })
                })
            ];

            if (telphinLegacyCompatOverride !== 'disabled') {
                settingsRequests.push(
                    fetch('/api/settings/system-status', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ key: 'telphin_legacy_compat_override', value: telphinLegacyCompatOverride })
                    })
                );
            }

            await Promise.all(settingsRequests);
            fetchSyncStatus();
        } catch (e) {
            console.error(e);
            alert('Ошибка сохранения!');
        } finally {
            setSavingSettings(false);
        }
    };

    const disableTelphinCompatLayer = async () => {
        if (!telphinLegacyShutdownReadiness?.ready_for_disable) {
            alert('Compat layer пока нельзя безопасно выключить. Сначала устраните блокирующие сигналы readiness.');
            return;
        }

        if (!window.confirm('Выключить Telphin compat layer сейчас? Это переведёт runtime override в disabled.')) {
            return;
        }

        setSavingSettings(true);
        try {
            const res = await fetch('/api/settings/system-status', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key: 'telphin_legacy_compat_override', value: 'disabled' })
            });

            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                throw new Error(data.error || 'Не удалось выключить compat layer');
            }

            setTelphinLegacyCompatOverride('disabled');
            await fetchSyncStatus();
        } catch (e: any) {
            console.error(e);
            alert(e.message || 'Ошибка выключения compat layer');
        } finally {
            setSavingSettings(false);
        }
    };

    // --- Effects ---

    useEffect(() => {
        fetchSyncStatus();
        checkOpenAI();
        fetchDbStats();
        fetchThroughput();

        const interval = setInterval(() => {
            fetchSyncStatus();
            fetchThroughput();
        }, 30000);
        return () => clearInterval(interval);
    }, []);

    // --- Helpers ---

    const getStatusTheme = (s: string) => {
        switch (s) {
            case 'ok': return { bg: 'bg-green-500', text: 'text-green-600', light: 'bg-green-50', border: 'border-green-100', label: 'В НОРМЕ' };
            case 'warning': return { bg: 'bg-yellow-500', text: 'text-yellow-600', light: 'bg-yellow-50', border: 'border-yellow-100', label: 'ВНИМАНИЕ' };
            case 'error': return { bg: 'bg-red-500', text: 'text-red-600', light: 'bg-red-50', border: 'border-red-100', label: 'ОШИБКА' };
            default: return { bg: 'bg-gray-400', text: 'text-gray-600', light: 'bg-gray-50', border: 'border-gray-100', label: 'НЕИЗВЕСТНО' };
        }
    };

    const getRusServiceName = (name: string) => {
        if (name.includes('Telphin Fallback')) return 'Fallback Sync Telphin';
        if (name.includes('Telphin Legacy Compat')) return 'Compat-Слой Telphin';
        if (name.includes('Telphin Backfill Sweep')) return 'Fallback Sweep Telphin';
        if (name.includes('Matching Backfill Sweep')) return 'Fallback Sweep Матчинга Backfill';
        if (name.includes('System Jobs Queue')) return 'Очередь Near Realtime Jobs';
        if (name.includes('RetailCRM Delta Queue')) return 'RetailCRM Delta Очередь';
        if (name.includes('RetailCRM History Queue')) return 'RetailCRM History Очередь';
        if (name.includes('Order Context Queue')) return 'Очередь Контекста Заказа';
        if (name.includes('Order Freshness SLA')) return 'SLA Свежести Заказа';
        if (name.includes('Transcription SLA')) return 'SLA Транскрибации';
        if (name.includes('Order Score SLA')) return 'SLA Пересчета Score';
        if (name.includes('Call Match Queue')) return 'Очередь Матчинга Звонков';
        if (name.includes('Manager Aggregate Queue')) return 'Очередь Агрегатов Менеджеров';
        if (name.includes('Nightly Reconciliation')) return 'Ночной Fallback Reconciliation';
        if (name.includes('Semantic Rules Queue')) return 'Очередь Семантических Правил';
        if (name.includes('RetailCRM Fallback')) return 'Fallback Sync RetailCRM';
        if (name.includes('Matching Fallback')) return 'Fallback Sweep Матчинга';
        if (name.includes('Score Refresh Queue')) return 'Очередь Пересчета Score';
        if (name.includes('Insight Refresh Queue')) return 'Очередь AI Инсайтов';
        if (name.includes('Transcription Queue')) return 'Очередь Транскрибации';
        if (name.includes('Transcription Fallback')) return 'Fallback Sweep Транскрибации';
        if (name.includes('History Fallback')) return 'Fallback Sync Истории';
        if (name.includes('Rule Engine')) return 'Движок Проверки Правил';
        if (name.includes('AI Insight Agent')) return 'Аналитик Бизнес-Инсайтов (AI)';
        return name;
    }

    const getIcon = (name: string) => {
        if (name.includes('Telphin Legacy Compat')) return '🧬';
        if (name.includes('Telphin')) return '☎️';
        if (name.includes('System Jobs Queue')) return '🧱';
        if (name.includes('RetailCRM Delta Queue')) return '📦';
        if (name.includes('RetailCRM History Queue')) return '🕘';
        if (name.includes('Order Context Queue')) return '🧾';
        if (name.includes('Order Freshness SLA')) return '⚡️';
        if (name.includes('Transcription SLA')) return '⏱️';
        if (name.includes('Order Score SLA')) return '🛰️';
        if (name.includes('Call Match Queue')) return '🔀';
        if (name.includes('Manager Aggregate Queue')) return '👥';
        if (name.includes('Nightly Reconciliation')) return '🌙';
        if (name.includes('Semantic Rules Queue')) return '🧩';
        if (name.includes('RetailCRM Fallback')) return '🧯';
        if (name.includes('RetailCRM')) return '🛍️';
        if (name.includes('Matching Fallback')) return '🧯';
        if (name.includes('Matching')) return '🔗';
        if (name.includes('Score Refresh')) return '📈';
        if (name.includes('Insight Refresh')) return '🧠';
        if (name.includes('Transcription Queue')) return '🎧';
        if (name.includes('Transcription Fallback')) return '🛟';
        if (name.includes('Transcription')) return '🎙️';
        if (name.includes('History Fallback')) return '🛟';
        if (name.includes('History')) return '⚡️';
        if (name.includes('Rule')) return '⚙️';
        if (name.includes('Insight')) return '🕵️‍♂️';
        return '⚙️';
    };

    const askSemion = (prompt: string) => {
        window.dispatchEvent(new CustomEvent('okk-consultant-ask', {
            detail: { orderId: null, prompt },
        }));
    };

    const formatQueueStageTitle = (service: string) => {
        if (service.includes('RetailCRM Delta Queue')) return 'Заказы из RetailCRM';
        if (service.includes('RetailCRM History Queue')) return 'История заказов';
        if (service.includes('Order Context Queue')) return 'Обогащение контекста заказа';
        if (service.includes('Call Match Queue')) return 'Связка звонков с заказами';
        if (service.includes('Transcription Queue')) return 'Расшифровка звонков';
        if (service.includes('Semantic Rules Queue')) return 'Проверка семантических правил';
        if (service.includes('Score Refresh Queue')) return 'Пересчёт оценки заказа';
        if (service.includes('Manager Aggregate Queue')) return 'Сводка по менеджерам';
        if (service.includes('Insight Refresh Queue')) return 'AI-инсайты по заказам';
        return getRusServiceName(service);
    };

    const formatQueueStatusLabel = (status: 'ok' | 'warning' | 'error') => {
        if (status === 'error') return 'нужно внимание';
        if (status === 'warning') return 'есть замедление';
        return 'работает штатно';
    };

    const formatSamplesLabel = (sampleSize: number | null | undefined) => {
        return `${sampleSize || 0} замеров`;
    };

    const formatLatency = (seconds: number | null) => {
        if (seconds === null) return 'n/a';
        if (seconds < 60) return `${seconds}с`;
        if (seconds < 3600) return `${Math.floor(seconds / 60)}м ${seconds % 60}с`;
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        return `${hours}ч ${minutes}м`;
    };

    const formatCompactDate = (value: string | null) => {
        if (!value) return 'n/a';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return 'n/a';
        return date.toLocaleString('ru-RU');
    };

    const queueStageCards = pipelineMetrics ? [
        pipelineMetrics.queueStages.retailcrmDelta,
        pipelineMetrics.queueStages.retailcrmHistory,
        pipelineMetrics.queueStages.orderContext,
        pipelineMetrics.queueStages.callMatch,
        pipelineMetrics.queueStages.transcription,
        pipelineMetrics.queueStages.semanticRules,
        pipelineMetrics.queueStages.scoreRefresh,
        pipelineMetrics.queueStages.managerAggregate,
        pipelineMetrics.queueStages.insightRefresh,
    ] : [];

    const queueHotspot = queueStageCards.length
        ? pipelineMetrics?.hotspotSummary.queue || null
        : null;

    const getQueueStageTheme = (status: 'ok' | 'warning' | 'error') => {
        if (status === 'error') return 'bg-red-50 border-red-200 text-red-700';
        if (status === 'warning') return 'bg-amber-50 border-amber-200 text-amber-700';
        return 'bg-emerald-50 border-emerald-200 text-emerald-700';
    };

    const latencyCards = [
        {
            title: 'От записи до готовой расшифровки',
            description: 'Показывает, как быстро новый звонок превращается в текст.',
            accent: 'text-violet-600',
            bg: 'bg-violet-50',
            metric: pipelineMetrics?.metrics.recordingReadyToTranscriptLatency,
            targetSeconds: pipelineMetrics?.sla.targets.transcriptionReadySeconds || null,
        },
        {
            title: 'От события по заказу до новой оценки',
            description: 'Показывает, как быстро заказ получает пересчитанный score после изменения.',
            accent: 'text-cyan-700',
            bg: 'bg-cyan-50',
            metric: pipelineMetrics?.metrics.orderEventToScoreLatency,
            targetSeconds: pipelineMetrics?.sla.targets.scoreRefreshSeconds || null,
        },
        {
            title: 'Скорость расшифровки',
            description: 'Сколько времени в среднем занимает сама транскрибация.',
            accent: 'text-purple-600',
            bg: 'bg-purple-50',
            metric: pipelineMetrics?.metrics.transcriptionLatency,
            targetSeconds: null,
        },
        {
            title: 'Скорость пересчёта score',
            description: 'Насколько быстро система обновляет оценку заказа.',
            accent: 'text-blue-600',
            bg: 'bg-blue-50',
            metric: pipelineMetrics?.metrics.scoreRefreshLatency,
            targetSeconds: null,
        },
        {
            title: 'Скорость смысловых правил',
            description: 'Время на AI и смысловые проверки по звонкам.',
            accent: 'text-fuchsia-600',
            bg: 'bg-fuchsia-50',
            metric: pipelineMetrics?.metrics.semanticRulesLatency,
            targetSeconds: null,
        },
        {
            title: 'Скорость сводки по менеджерам',
            description: 'Как быстро обновляется агрегированная статистика.',
            accent: 'text-emerald-600',
            bg: 'bg-emerald-50',
            metric: pipelineMetrics?.metrics.managerAggregateLatency,
            targetSeconds: null,
        },
        {
            title: 'От score до сводки',
            description: 'Показывает путь от оценки заказа до общей статистики.',
            accent: 'text-amber-600',
            bg: 'bg-amber-50',
            metric: pipelineMetrics?.metrics.scoreToAggregateLatency,
            targetSeconds: null,
        },
        {
            title: 'От найденного звонка до сводки',
            description: 'Путь от матчинга звонка до обновлённых агрегатов.',
            accent: 'text-rose-600',
            bg: 'bg-rose-50',
            metric: pipelineMetrics?.metrics.callMatchToAggregateLatency,
            targetSeconds: null,
        },
    ];

    const retryKindCards = pipelineMetrics ? [
        {
            key: 'dependency_wait',
            title: 'Ждут зависимостей',
            value: pipelineMetrics.metrics.recovery.retryBacklogByKind.dependency_wait || 0,
            bg: 'bg-amber-50',
            accent: 'text-amber-700',
        },
        {
            key: 'rate_limit',
            title: 'Упёрлись в лимиты',
            value: pipelineMetrics.metrics.recovery.retryBacklogByKind.rate_limit || 0,
            bg: 'bg-rose-50',
            accent: 'text-rose-700',
        },
        {
            key: 'network',
            title: 'Сеть / таймауты',
            value: pipelineMetrics.metrics.recovery.retryBacklogByKind.network || 0,
            bg: 'bg-blue-50',
            accent: 'text-blue-700',
        },
        {
            key: 'ai',
            title: 'AI / OpenAI',
            value: pipelineMetrics.metrics.recovery.retryBacklogByKind.ai || 0,
            bg: 'bg-purple-50',
            accent: 'text-purple-700',
        },
        {
            key: 'generic',
            title: 'Прочие сбои',
            value: pipelineMetrics.metrics.recovery.retryBacklogByKind.generic || 0,
            bg: 'bg-gray-100',
            accent: 'text-gray-700',
        },
    ] : [];

    const dominantRetryCause = retryKindCards.length
        ? pipelineMetrics?.hotspotSummary.dominantRetryCause || null
        : null;

    // --- State: Transcription Details ---
    const [showTranscriptionModal, setShowTranscriptionModal] = useState(false);
    const [transcriptionDetails, setTranscriptionDetails] = useState<TranscriptionDetails | null>(null);
    const [loadingDetails, setLoadingDetails] = useState(false);
    const activeTranscriptionCalls = (dbStats?.queuedCalls || 0) + (dbStats?.processingCalls || 0);
    const transcriptionCompletionRate = dbStats
        ? Math.round((dbStats.transcribedCalls / (dbStats.transcribedCalls + activeTranscriptionCalls || 1)) * 100)
        : 0;

    const fetchTranscriptionDetails = async () => {
        setLoadingDetails(true);
        try {
            const res = await fetch('/api/system/transcription-details');
            const data = await res.json();
            if (data.queue || data.completed) {
                setTranscriptionDetails(data);
                setShowTranscriptionModal(true);
            }
        } catch (e) { console.error(e); } finally { setLoadingDetails(false); }
    };

    return (
        <div className="min-h-full w-full overflow-auto bg-[#eef3f7]">
        <div className="w-full space-y-0">

            <div className="bg-white border-b border-slate-200 p-5">
                <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                    <div className="max-w-3xl">
                        <div className="text-[10px] font-black uppercase tracking-[0.25em] text-blue-600 mb-2">Статус систем простыми словами</div>
                        <h2 className="text-2xl font-black text-gray-900 tracking-tight">Где всё в порядке, а где уже начинается задержка</h2>
                        <p className="text-sm text-gray-600 mt-2 leading-relaxed">
                            Этот экран нужен, чтобы быстро понять три вещи: какие цепочки идут без задержки, какая очередь сейчас тормозит пайплайн и нужно ли оператору вмешиваться вручную.
                        </p>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 w-full lg:w-auto">
                        <button onClick={() => askSemion('Объясни простыми словами, что сейчас происходит на дашборде статуса систем.')} className="px-3 py-2 rounded-xl bg-slate-50 text-slate-700 text-[10px] font-black uppercase tracking-widest hover:bg-slate-900 hover:text-white transition-colors">
                            Спросить Семёна: что происходит
                        </button>
                        <button onClick={() => askSemion('Какая метрика на этом экране самая тревожная и почему?')} className="px-3 py-2 rounded-xl bg-amber-50 text-amber-700 text-[10px] font-black uppercase tracking-widest hover:bg-amber-500 hover:text-white transition-colors">
                            Что самое тревожное
                        </button>
                        <button onClick={() => askSemion('Что оператору делать первым делом, если на этом дашборде есть отклонения?')} className="px-3 py-2 rounded-xl bg-blue-50 text-blue-700 text-[10px] font-black uppercase tracking-widest hover:bg-blue-600 hover:text-white transition-colors">
                            Что делать оператору
                        </button>
                    </div>
                </div>
            </div>

            {/* ALERT: Technical Failure Log */}
            {lastRunError && (
                <div className="bg-red-50 border border-red-500 rounded-xl p-3 shadow-lg">
                    <div className="flex items-center gap-2 mb-2">
                        <div className="w-8 h-8 bg-red-500 text-white rounded-lg flex items-center justify-center text-lg">🚨</div>
                        <div>
                            <h2 className="text-xs font-black text-red-900 leading-none uppercase">Ошибка Запуска</h2>
                            <p className="text-[9px] text-red-700 font-bold uppercase tracking-wider mt-0.5">{lastRunError.service}</p>
                        </div>
                        <button onClick={() => setLastRunError(null)} className="ml-auto text-red-400 hover:text-red-600 text-[10px] font-bold">ЗАКРЫТЬ</button>
                    </div>
                    <div className="bg-white/50 border border-red-200 rounded-lg p-2 max-h-24 overflow-y-auto">
                        <code className="text-[9px] text-red-800 font-mono whitespace-pre-wrap">
                            {lastRunError.error}
                        </code>
                    </div>
                </div>
            )}

            {/* HEADER & GLOBAL HEALTH */}
            <div className="flex items-center justify-between border-b border-slate-200 bg-white px-5 py-4 relative overflow-hidden group">
                <div className="absolute right-0 top-0 bottom-0 w-32 opacity-[0.03] pointer-events-none group-hover:opacity-[0.08] transition-opacity">
                    <img src="/images/agents/igor.png" alt="" className="h-full object-contain object-right" />
                </div>

                <div className="flex items-center gap-4">
                    <div className="relative">
                        <img src="/images/agents/igor.png" alt="Igor" className="w-12 h-12 rounded-xl object-cover border-2 border-gray-900 shadow-lg" />
                        <div className="absolute -bottom-1 -right-1 w-4 h-4 bg-green-500 rounded-full border-2 border-white animate-pulse"></div>
                    </div>
                    <div>
                        <div className="flex items-center gap-2">
                            <h1 className="text-lg font-black text-gray-900 tracking-tighter uppercase">Игорь: Диспетчер мониторинга</h1>
                            <span className="px-2 py-0.5 bg-blue-600 text-white text-[8px] font-bold rounded uppercase tracking-widest shadow-sm">LIVE MONITOR V1.3</span>
                        </div>
                        <p className="text-[9px] font-bold text-gray-400 uppercase tracking-tight">Панель оператора // Обновлено: {lastUpdated ? lastUpdated.toLocaleTimeString() : '...'}</p>
                    </div>
                </div>

                <div className="flex items-center gap-5 relative z-10">
                    <div className="text-right">
                        <div className="text-[8px] font-black text-gray-300 uppercase tracking-widest">Заказов в базе</div>
                        <div className="text-sm font-black text-gray-900">{dbStats?.workingOrders || 0}</div>
                    </div>
                    <button
                        onClick={() => { fetchSyncStatus(); checkOpenAI(); fetchDbStats(); }}
                        disabled={loadingSync}
                        className="w-10 h-10 bg-gray-900 text-white rounded-xl flex items-center justify-center hover:bg-blue-600 transition-all active:scale-90 text-lg shadow-md"
                    >
                        {loadingSync ? '...' : '🔄'}
                    </button>
                </div>
            </div>

            {/* LIVE MONITOR: Trends Section - MOVED ABOVE OPENAI FOR VISIBILITY */}
            <div className="grid grid-cols-1 gap-0 border-b border-slate-200 bg-white md:grid-cols-4">
                <div className="md:col-span-3 border-r border-slate-200 bg-white p-5 relative overflow-hidden">
                    <div className="flex items-center justify-between mb-4">
                        <h3 className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Пульс системы: кто реально работал в последние окна</h3>
                        <div className="flex gap-4 text-[9px] font-black uppercase text-gray-300">
                            <span>15 минут</span>
                            <span>1 час</span>
                            <span>4 часа</span>
                        </div>
                    </div>

                    <div className="space-y-3">
                        {loadingThroughput ? (
                            <div className="py-10 text-center opacity-20 italic text-[10px] font-bold uppercase tracking-widest">Анализ активности...</div>
                        ) : throughput.map((m, idx) => {
                            const diffMin = m.last_activity ? Math.floor((Date.now() - new Date(m.last_activity).getTime()) / 60000) : null;
                            let statusColor = 'bg-gray-200';
                            if (diffMin !== null) {
                                if (diffMin < 10) statusColor = 'bg-green-500';
                                else if (diffMin < 60) statusColor = 'bg-yellow-500';
                            }

                            return (
                                <div key={idx} className="flex items-center gap-4 group">
                                    <div className="w-24 flex-shrink-0">
                                        <div className="text-[8px] font-black text-gray-400 uppercase truncate" title={m.role}>{m.role.split(' ')[0]}</div>
                                        <div className="text-[10px] font-black text-gray-900 truncate">{m.label}</div>
                                    </div>
                                    <div className={`w-2 h-2 rounded-full flex-shrink-0 ${statusColor}`}></div>
                                    <div className="flex-1 h-8 bg-gray-50 rounded-lg border border-gray-100/50 flex items-center px-4 justify-between group-hover:bg-white transition-all">
                                        <div className="grid grid-cols-3 w-48 text-center text-[11px] font-black text-gray-400">
                                            <span className={m['15m'] > 0 ? 'text-blue-600' : ''}>{m['15m']}</span>
                                            <span className={m['1h'] > 0 ? 'text-gray-900' : ''}>{m['1h']}</span>
                                            <span>{m['4h']}</span>
                                        </div>
                                        <div className="text-[9px] font-bold text-gray-400 uppercase">
                                            {m.last_activity ? new Date(m.last_activity).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '--:--'}
                                        </div>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>

                {/* Vertical Mini Stats for Quick Look */}
                <div className="space-y-0 border-t border-slate-200 md:border-t-0">
                    <div className="bg-blue-600 p-4 text-white">
                        <div className="text-[9px] font-black uppercase tracking-widest opacity-60 mb-1">Матчи (24ч)</div>
                        <div className="text-3xl font-black">{dbStats?.matchedCalls || 0}</div>
                    </div>
                    <div className="border-t border-white/20 bg-purple-600 p-4 text-white">
                        <div className="text-[9px] font-black uppercase tracking-widest opacity-60 mb-1">Транскрипции</div>
                        <div className="text-3xl font-black">{dbStats?.transcribedCalls || 0}</div>
                    </div>
                </div>
            </div>

            <div className="grid grid-cols-1 gap-0 border-b border-slate-200 bg-white md:grid-cols-2 xl:grid-cols-5">
                {latencyCards.map((card) => (
                    <div key={card.title} className={`border-r border-slate-200 p-4 ${card.bg}`}>
                        <div className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-2">{card.title}</div>
                        <div className="text-[10px] font-bold text-gray-500 leading-relaxed mb-3">{card.description}</div>
                        <div className="flex items-end justify-between gap-4 mb-2">
                            <div>
                                <div className={`text-[10px] font-black uppercase tracking-widest ${card.accent}`}>обычно</div>
                                <div className="text-xl font-black text-gray-900">{formatLatency(card.metric?.p50Seconds || null)}</div>
                            </div>
                            <div className="text-right">
                                <div className={`text-[10px] font-black uppercase tracking-widest ${card.accent}`}>в плохие моменты</div>
                                <div className="text-xl font-black text-gray-900">{formatLatency(card.metric?.p95Seconds || null)}</div>
                            </div>
                        </div>
                        <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wide">
                            {formatSamplesLabel(card.metric?.sampleSize)}
                        </div>
                        {card.targetSeconds && (
                            <div className="text-[9px] font-bold text-gray-500 mt-2">
                                Цель SLA: до {formatLatency(card.targetSeconds)}
                            </div>
                        )}
                    </div>
                ))}
            </div>

            <div className="grid grid-cols-1 gap-0 border-b border-slate-200 bg-white md:grid-cols-4">
                <div className="border-r border-slate-200 bg-white p-4">
                    <div className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-2">Успешно завершено за 24 часа</div>
                    <div className="text-3xl font-black text-gray-900">{pipelineMetrics?.metrics.recovery.completedLast24h || 0}</div>
                </div>
                <div className="border-r border-slate-200 bg-amber-50 p-4">
                    <div className="text-[9px] font-black uppercase tracking-widest text-amber-600 mb-2">Попыток повторного запуска за 24 часа</div>
                    <div className="text-3xl font-black text-gray-900">{pipelineMetrics?.metrics.recovery.retryAttemptsLast24h || 0}</div>
                </div>
                <div className="border-r border-slate-200 bg-blue-50 p-4">
                    <div className="text-[9px] font-black uppercase tracking-widest text-blue-600 mb-2">Задач ушло на повтор за 24 часа</div>
                    <div className="text-3xl font-black text-gray-900">{pipelineMetrics?.metrics.recovery.retriedJobsLast24h || 0}</div>
                </div>
                <div className="bg-red-50 p-4">
                    <div className="text-[9px] font-black uppercase tracking-widest text-red-600 mb-2">Задач упало в dead letter за 24 часа</div>
                    <div className="text-3xl font-black text-gray-900">{pipelineMetrics?.metrics.recovery.deadLettersLast24h || 0}</div>
                </div>
            </div>

            <div className="grid grid-cols-1 gap-0 border-b border-slate-200 md:grid-cols-2">
                <div className={`border-r border-slate-200 p-4 ${queueHotspot?.status === 'error' ? 'bg-red-50 border-red-200' : queueHotspot?.status === 'warning' ? 'bg-amber-50 border-amber-200' : 'bg-emerald-50 border-emerald-200'}`}>
                        <div className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-2">Главное узкое место прямо сейчас</div>
                        <div className="text-lg font-black text-gray-900">{queueHotspot ? formatQueueStageTitle(queueHotspot.service) : 'Активного узкого места сейчас нет'}</div>
                    <div className="text-[10px] font-bold uppercase tracking-wide text-gray-500 mt-2">
                        {queueHotspot
                            ? `ждут запуска ${queueHotspot.queued} · в работе ${queueHotspot.processing}${queueHotspot.processingLimit ? `/${queueHotspot.processingLimit}` : ''} · dead letter ${queueHotspot.deadLetter} · самая старая задача ждёт ${formatLatency(queueHotspot.oldestQueuedSeconds)}`
                            : 'все очереди сейчас в рабочем диапазоне'}
                    </div>
                    {pipelineMetrics?.hotspotSummary.operatorMessage && (
                        <div className="text-[10px] font-bold text-gray-600 mt-3 leading-relaxed">
                            {pipelineMetrics.hotspotSummary.operatorMessage}
                        </div>
                    )}
                    {queueHotspot?.lastErrorSnippet && (
                        <div className="mt-3 rounded-xl border border-black/5 bg-white/60 px-3 py-2">
                            <div className="text-[8px] font-black uppercase tracking-widest text-gray-400 mb-1">Последняя ошибка worker</div>
                            <div className="text-[10px] font-bold text-gray-700 leading-relaxed">{queueHotspot.lastErrorSnippet}</div>
                            {queueHotspot.lastErrorAt && (
                                <div className="text-[8px] text-gray-400 font-bold mt-1">
                                    {new Date(queueHotspot.lastErrorAt).toLocaleString('ru-RU')}
                                </div>
                            )}
                        </div>
                    )}
                </div>
                <div className={`p-4 ${dominantRetryCause ? retryKindCards.find((card) => card.key === dominantRetryCause.kind)?.bg || 'bg-white border-gray-100' : 'bg-white border-gray-100'}`}>
                    <div className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-2">Основная причина повторных запусков</div>
                    <div className="text-lg font-black text-gray-900">{dominantRetryCause ? retryKindCards.find((card) => card.key === dominantRetryCause.kind)?.title || dominantRetryCause.kind : 'Повторные запуски сейчас не копятся'}</div>
                    <div className="text-[10px] font-bold uppercase tracking-wide text-gray-500 mt-2">
                        {dominantRetryCause ? `${dominantRetryCause.count} задач сейчас ждут повторного прогона` : 'очередь повторов сейчас пустая'}
                    </div>
                </div>
            </div>

            <div className="grid grid-cols-1 gap-0 border-b border-slate-200 bg-white md:grid-cols-2 xl:grid-cols-5">
                {retryKindCards.map((card) => (
                    <div key={card.key} className={`border-r border-slate-200 p-4 ${card.bg}`}>
                        <div className={`text-[9px] font-black uppercase tracking-widest mb-2 ${card.accent}`}>{card.title}</div>
                        <div className="text-3xl font-black text-gray-900">{card.value}</div>
                        <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wide mt-2">сейчас в очереди повторов</div>
                    </div>
                ))}
            </div>

            <div className="grid grid-cols-1 gap-0 border-b border-slate-200 bg-white md:grid-cols-2 xl:grid-cols-4">
                <div className="border-r border-slate-200 bg-white p-4">
                    <div className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-2">Свежесть заказа в ОКК</div>
                    <div className="text-3xl font-black text-gray-900">{formatLatency(pipelineMetrics?.sla.indicators.orderFreshnessSeconds || null)}</div>
                    <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wide mt-2">max(cursor lag, event→score p95)</div>
                    <div className="text-[9px] font-bold text-gray-500 mt-1">Цель SLA: до {formatLatency(pipelineMetrics?.sla.targets.orderFreshnessSeconds || null)}</div>
                </div>
                <div className="border-r border-slate-200 bg-white p-4">
                    <div className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-2">Насколько отстаёт поток истории</div>
                    <div className="text-3xl font-black text-gray-900">{formatLatency(pipelineMetrics?.metrics.retailcrmHistoryCursorLagSeconds || null)}</div>
                    <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wide mt-2">по изменениям истории заказов</div>
                </div>
                <div className="border-r border-slate-200 bg-purple-50 p-4">
                    <div className="text-[9px] font-black uppercase tracking-widest text-purple-600 mb-2">Самая старая задача на расшифровку</div>
                    <div className="text-3xl font-black text-gray-900">{formatLatency(pipelineMetrics?.metrics.transcriptionQueueOldestSeconds || null)}</div>
                    <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wide mt-2">как долго ждёт самый старый звонок</div>
                    <div className="text-[9px] font-bold text-gray-500 mt-1">Цель SLA p95: до {formatLatency(pipelineMetrics?.sla.targets.transcriptionReadySeconds || null)}</div>
                </div>
                <div className="bg-blue-50 p-4">
                    <div className="text-[9px] font-black uppercase tracking-widest text-blue-600 mb-2">Самая старая задача на пересчёт score</div>
                    <div className="text-3xl font-black text-gray-900">{formatLatency(pipelineMetrics?.metrics.scoreQueueOldestSeconds || null)}</div>
                    <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wide mt-2">как долго ждёт самый старый пересчёт</div>
                    <div className="text-[9px] font-bold text-gray-500 mt-1">Цель SLA p95: до {formatLatency(pipelineMetrics?.sla.targets.scoreRefreshSeconds || null)}</div>
                </div>
            </div>

            <div className="border-b border-slate-200 bg-white p-5">
                <div className="flex items-center justify-between mb-4">
                    <h3 className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Все очереди по этапам</h3>
                    <div className="text-[9px] font-black uppercase tracking-widest text-gray-400">
                        ждут запуска {pipelineMetrics?.summary.queuedTotal || 0} / в работе {pipelineMetrics?.summary.processingTotal || 0}
                    </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                    {queueStageCards.map((queue) => (
                        <div key={queue.service} className={`border p-4 ${getQueueStageTheme(queue.status)}`}>
                            <div className="flex items-center justify-between mb-3">
                                <div className="text-[10px] font-black uppercase tracking-widest">{formatQueueStageTitle(queue.service)}</div>
                                <div className="text-[8px] font-black uppercase">{formatQueueStatusLabel(queue.status)}</div>
                            </div>
                            <div className="grid grid-cols-2 gap-2 text-[10px] font-black uppercase tracking-wide mb-3">
                                <div className="rounded-lg bg-white/70 px-2 py-2">
                                    <div className="text-gray-400">Ждут запуска</div>
                                    <div className="text-lg text-gray-900">{queue.queued}</div>
                                </div>
                                <div className="rounded-lg bg-white/70 px-2 py-2">
                                    <div className="text-gray-400">В работе</div>
                                    <div className="text-lg text-gray-900">{queue.processing}{queue.processingLimit ? `/${queue.processingLimit}` : ''}</div>
                                </div>
                                <div className="rounded-lg bg-white/70 px-2 py-2">
                                    <div className="text-gray-400">Dead letter</div>
                                    <div className="text-lg text-gray-900">{queue.deadLetter}</div>
                                </div>
                                <div className="rounded-lg bg-white/70 px-2 py-2">
                                    <div className="text-gray-400">Самая старая</div>
                                    <div className="text-sm text-gray-900">{formatLatency(queue.oldestQueuedSeconds)}</div>
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            </div>

            {/* OPENAI STATUS CARD */}
            {openai.status !== 'loading' && (
                <div className={`border-b border-slate-200 p-4 relative overflow-hidden transition-all ${openai.status === 'ok'
                    ? 'bg-gradient-to-br from-white to-green-50 border-green-200'
                    : 'bg-gradient-to-br from-white to-red-50 border-red-200'
                    }`}>
                    <div className="flex items-start justify-between">
                        <div className="flex items-center gap-3">
                            <div className={`w-10 h-10 rounded-lg flex items-center justify-center text-xl shadow-inner ${openai.status === 'ok' ? 'bg-green-100 text-green-600' : 'bg-red-100 text-red-600'
                                }`}>
                                🧠
                            </div>
                            <div>
                                <h3 className="font-bold text-gray-900 text-sm">Связь с OpenAI</h3>
                                <div className="flex items-center gap-2 mt-0.5">
                                    <div className={`w-2 h-2 rounded-full ${openai.status === 'ok' ? 'bg-green-500 animate-pulse' : 'bg-red-500'}`} />
                                    <span className={`text-xs font-semibold uppercase tracking-wide ${openai.status === 'ok' ? 'text-green-700' : 'text-red-700'
                                        }`}>
                                        {openai.status === 'ok' ? 'Связь есть' : 'Есть ошибка'}
                                    </span>
                                </div>
                            </div>
                        </div>

                        {openai.status === 'ok' && openai.models && (
                            <div className="hidden md:flex flex-col items-end gap-1">
                                <div className="flex gap-1">
                                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${openai.models.has_fast ? 'bg-blue-100 text-blue-700 border-blue-200' : 'bg-gray-100 text-gray-400 border-gray-200'}`}>{openai.models.fast}</span>
                                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${openai.models.has_accurate ? 'bg-blue-100 text-blue-700 border-blue-200' : 'bg-gray-100 text-gray-400 border-gray-200'}`}>{openai.models.accurate}</span>
                                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${openai.models.has_whisper ? 'bg-purple-100 text-purple-700 border-purple-200' : 'bg-gray-100 text-gray-400 border-gray-200'}`}>Whisper</span>
                                </div>
                                <span className="text-[9px] text-gray-400 font-mono">Key: {openai.key_preview}</span>
                            </div>
                        )}

                        {openai.status === 'error' && (
                            <div className="text-right">
                                <div className="bg-red-100 text-red-800 px-2 py-1 rounded text-[10px] font-bold border border-red-200 inline-block mb-1">
                                    {openai.code || 'UNKNOWN ERROR'}
                                </div>
                                {openai.reason === 'insufficient_quota' && (
                                    <div className="text-[10px] font-bold text-red-600 animate-bounce">
                                        Check Balance! 💸
                                    </div>
                                )}
                            </div>
                        )}
                    </div>


                    <div className="mt-3 pt-3 border-t border-gray-100/50 flex justify-between items-center">
                        <p className={`text-xs ${openai.status === 'ok' ? 'text-gray-500' : 'text-red-600 font-medium'}`}>
                            {openai.message}
                        </p>

                        {openai.billing_url && (
                            <a
                                href={openai.billing_url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="group flex items-center gap-1 text-[10px] font-black uppercase tracking-widest text-gray-400 hover:text-blue-600 transition-colors"
                            >
                                Баланс и биллинг
                                <svg className="w-3 h-3 group-hover:translate-x-0.5 transition-transform" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" /></svg>
                            </a>
                        )}
                    </div>
                </div>
            )}

            {/* CORE MONITORING TABLE */}
            <div className="border-b border-slate-200 bg-white overflow-hidden">
                <div className="overflow-x-auto text-[10px]">
                    <table className="w-full text-left border-collapse">
                        <thead>
                            <tr className="bg-gray-50/50 border-b border-gray-100 text-[9px]">
                                <th className="px-5 py-2 font-black text-gray-300 uppercase tracking-widest">Механизм</th>
                                <th className="px-5 py-2 font-black text-gray-300 uppercase tracking-widest text-center">Статус</th>
                                <th className="px-5 py-2 font-black text-gray-300 uppercase tracking-widest">Последний запуск</th>
                                <th className="px-5 py-2 font-black text-gray-300 uppercase tracking-widest">Диагностика</th>
                                <th className="px-5 py-2 font-black text-gray-300 uppercase tracking-widest text-right">Управление</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-50">
                            {syncStatuses.map((s, idx) => {
                                const theme = getStatusTheme(s.status);
                                return (
                                    <tr key={idx} className="hover:bg-gray-50/50 transition-colors">
                                        <td className="px-5 py-3 whitespace-nowrap">
                                            <div className="flex items-center gap-3">
                                                <div className="relative">
                                                    <div className="w-9 h-9 bg-white rounded-lg shadow-sm border border-gray-100 flex items-center justify-center text-sm relative z-10">
                                                        {getIcon(s.service)}
                                                    </div>
                                                    <div className="absolute -top-1 -left-1 w-5 h-5 z-20">
                                                        <img
                                                            src={(s.service.includes('Insight') || s.service.includes('Rule')) ? "/images/agents/anna.png" : "/images/agents/semen.png"}
                                                            alt=""
                                                            className="w-full h-full object-cover rounded-full border border-white shadow-sm"
                                                        />
                                                    </div>
                                                </div>
                                                <div>
                                                    <div className="flex items-center gap-1.5">
                                                        <div className="font-black text-gray-900 leading-tight">{getRusServiceName(s.service)}</div>
                                                        <span className="text-[7px] px-1 bg-gray-100 text-gray-400 rounded font-bold uppercase">
                                                            {(s.service.includes('Insight') || s.service.includes('Rule')) ? 'АННА' : 'СЕМЁН'}
                                                        </span>
                                                    </div>
                                                    <div className="text-[8px] font-bold text-gray-400 uppercase leading-none">{s.service}</div>
                                                </div>
                                            </div>
                                        </td>
                                        <td className="px-5 py-2 text-center">
                                            <div className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full ${theme.light} ${theme.text} font-black border ${theme.border} text-[8px]`}>
                                                <span className={`w-1 h-1 rounded-full ${theme.bg}`}></span>
                                                {theme.label}
                                            </div>
                                        </td>
                                        <td className="px-5 py-2 whitespace-nowrap font-bold text-gray-600">
                                            {s.last_run ? new Date(s.last_run).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '---'}
                                        </td>
                                        <td className="px-5 py-2 max-w-xs xl:max-w-md">
                                            <div className="truncate font-medium text-gray-500" title={s.reason || s.details}>
                                                {s.reason || s.details}
                                            </div>
                                            {!s.reason && s.cursor && (
                                                <div className="text-[7px] font-mono leading-none text-gray-400 mt-0.5">
                                                    {s.cursor.replace('T', ' ').replace('Z', '').split('.')[0]}
                                                </div>
                                            )}
                                        </td>
                                        <td className="px-5 py-2 text-right">
                                            <button
                                                onClick={() => run(`svc:${s.service}`, () => runService(s.service))}
                                                disabled={isPending(`svc:${s.service}`)}
                                                aria-busy={isPending(`svc:${s.service}`) || undefined}
                                                className={`px-3 py-1 rounded-lg font-black uppercase tracking-widest active:scale-95 text-[8px] disabled:opacity-50 disabled:cursor-not-allowed ${s.status === 'ok' ? 'bg-gray-100 text-gray-800 hover:bg-blue-600 hover:text-white' : 'bg-blue-600 text-white hover:bg-blue-700'}`}
                                            >
                                                {isPending(`svc:${s.service}`) ? '⏳ ЗАПУСКАЕМ…' : '▶ ЗАПУСТИТЬ'}
                                            </button>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            </div>

            <div className="grid grid-cols-1 gap-0 border-b border-slate-200 bg-white lg:grid-cols-4">

                {/* RULES INVENTORY - Ultra Compact */}
                <div className="lg:col-span-2 border-r border-slate-200 bg-white p-4">
                    <div className="flex items-center justify-between mb-2">
                        <h3 className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Реестр Правил (ОКК)</h3>
                        <div className="flex gap-2 text-[8px] font-black">
                            <span className="text-green-600">ВКЛ: {allRules.filter(r => r.is_active).length}</span>
                            <span className="text-gray-300">ВЫКЛ: {allRules.filter(r => !r.is_active).length}</span>
                        </div>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 max-h-[120px] overflow-y-auto pr-1">
                        {allRules.map((rule, idx) => (
                            <div key={idx} className={`px-2 py-1 border flex items-center justify-between gap-2 ${rule.is_active ? 'bg-white border-gray-100' : 'bg-gray-50 border-gray-200'}`}>
                                <div className="truncate font-bold text-gray-700 text-[9px]">{rule.name}</div>
                                <div className={`text-[7px] font-black uppercase ${rule.is_active ? 'text-green-500' : 'text-gray-400'}`}>
                                    {rule.is_active ? 'ВКЛ' : 'ВЫКЛ'}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>

                {/* AI INSIGHTS LOG - NEW */}
                <div className="lg:col-span-2 bg-white p-4">
                    <div className="flex items-center justify-between mb-2">
                        <h3 className="text-[10px] font-black text-gray-400 uppercase tracking-widest text-blue-600">Лента инсайтов (Insight Agent)</h3>
                        <div className="text-[8px] font-black text-gray-300 uppercase underline cursor-pointer hover:text-blue-500">ВСЕ ИНСАЙТЫ</div>
                    </div>

                    <div className="space-y-1 max-h-[120px] overflow-y-auto pr-1">
                        {insightLogs.length > 0 ? insightLogs.map((log, idx) => (
                            <div key={idx} className="px-2 py-1.5 bg-blue-50/30 border border-blue-100/50 flex items-start gap-3">
                                <div className="text-[9px] font-black text-blue-500 bg-white border border-blue-100 w-10 h-5 flex items-center justify-center rounded">#{log.order_number}</div>
                                <div className="flex-1">
                                    <div className="text-[9px] font-bold text-gray-700 leading-tight">{log.summary}</div>
                                    <div className="text-[7px] text-gray-400 uppercase font-bold mt-0.5">{new Date(log.time).toLocaleTimeString()}</div>
                                </div>
                            </div>
                        )) : (
                            <div className="h-full flex items-center justify-center py-10 opacity-30 italic text-[10px]">Ожидание данных от Агента...</div>
                        )}
                    </div>
                </div>

                {/* Transcription + Stats in one column maybe? No, keep separate but smaller */}
                <div className="border-r border-slate-200 bg-white p-4 flex flex-col justify-between h-full">
                    <h3 className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-2">Транскрибация</h3>
                    <div className="flex items-center justify-between text-[11px] font-black text-purple-600 mb-1">
                        <span>Готово</span>
                        <span>{transcriptionCompletionRate}%</span>
                    </div>
                    <div className="w-full h-1 bg-purple-50 rounded-full overflow-hidden mb-3">
                        <div className="h-full bg-purple-500" style={{ width: `${transcriptionCompletionRate}%` }}></div>
                    </div>
                    <div className="space-y-1 text-[8px] font-black uppercase tracking-wide mb-3">
                        <div className="flex items-center justify-between text-purple-600">
                            <span>В очереди</span>
                            <span>{dbStats?.queuedCalls || 0}</span>
                        </div>
                        <div className="flex items-center justify-between text-blue-600">
                            <span>В обработке</span>
                            <span>{dbStats?.processingCalls || 0}</span>
                        </div>
                        <div className="flex items-center justify-between text-red-600">
                            <span>Ошибки</span>
                            <span>{dbStats?.failedCalls || 0}</span>
                        </div>
                        <div className="flex items-center justify-between text-gray-500">
                            <span>Skip</span>
                            <span>{dbStats?.skippedCalls || 0}</span>
                        </div>
                    </div>
                    <button
                        onClick={fetchTranscriptionDetails}
                        disabled={loadingDetails}
                        aria-busy={loadingDetails || undefined}
                        className="w-full py-1.5 bg-purple-50 text-purple-600 text-[8px] font-black uppercase tracking-widest hover:bg-purple-600 hover:text-white disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        {loadingDetails ? 'ЗАГРУЖАЕМ…' : 'ОЧЕРЕДЬ'}
                    </button>
                </div>

                {/* Settings Block - Dense */}
                <div className="bg-gray-900 p-4 text-white flex flex-col justify-between h-full">
                    <div className="space-y-2">
                        <div>
                            <div className="text-[8px] font-black text-gray-500 uppercase mb-1">Realtime ownership</div>
                            <select
                                value={realtimePipelineOverride}
                                onChange={(e) => setRealtimePipelineOverride(e.target.value as RealtimePipelineOverride)}
                                className="w-full bg-gray-800 border-none rounded px-2 py-1 text-[10px] font-bold text-white"
                            >
                                <option value="inherit">Наследовать env ({realtimePipelineDefaultEnabled ? 'ON' : 'OFF'})</option>
                                <option value="enabled">Принудительно ON</option>
                                <option value="disabled">Принудительно OFF</option>
                            </select>
                            <div className="mt-1 text-[8px] font-bold uppercase tracking-wide text-gray-400">
                                Сейчас эффективно: {realtimePipelineEffectiveEnabled ? 'realtime pipeline ON' : 'fallback mode'}
                            </div>
                        </div>
                        <div>
                            <div className="text-[8px] font-black text-gray-500 uppercase mb-1">Telphin compat layer</div>
                            <select
                                value={telphinLegacyCompatOverride}
                                onChange={(e) => setTelphinLegacyCompatOverride(e.target.value as TelphinLegacyCompatOverride)}
                                className="w-full bg-gray-800 border-none rounded px-2 py-1 text-[10px] font-bold text-white"
                            >
                                <option value="inherit">Наследовать env ({telphinLegacyCompatDefaultEnabled ? 'ON' : 'OFF'})</option>
                                <option value="enabled">Принудительно ON</option>
                                {telphinLegacyCompatOverride === 'disabled' && <option value="disabled">Принудительно OFF</option>}
                            </select>
                            <div className="mt-1 text-[8px] font-bold uppercase tracking-wide text-gray-400">
                                Сейчас эффективно: {telphinLegacyCompatEffectiveEnabled ? 'compat layer ON' : 'compat layer OFF'}
                            </div>
                            <div className="mt-2 rounded bg-gray-800/80 p-2 text-[8px]">
                                <div className="flex items-center justify-between text-gray-300 uppercase font-black tracking-wide">
                                    <span>Legacy shutdown</span>
                                    <span className={telphinLegacyShutdownReadiness?.ready_for_disable ? 'text-green-400' : telphinLegacyShutdownReadiness?.already_disabled ? 'text-blue-300' : 'text-yellow-300'}>
                                        {telphinLegacyShutdownReadiness?.already_disabled
                                            ? 'already off'
                                            : telphinLegacyShutdownReadiness?.ready_for_disable
                                            ? 'ready'
                                            : 'blocked'}
                                    </span>
                                </div>
                                <div className="mt-1 text-gray-400 font-bold leading-tight">
                                    Последняя canonical активность: {formatCompactDate(telphinLegacyShutdownReadiness?.latest_canonical_call_at || null)}
                                </div>
                                <div className="mt-1 text-gray-400 font-bold leading-tight">
                                    Прямые app readers legacy-таблиц: {telphinLegacyShutdownReadiness?.direct_application_readers_detected ? 'обнаружены' : 'не найдены'}
                                </div>
                                {telphinLegacyShutdownReadiness?.reasons?.slice(0, 3).map((reason, idx) => (
                                    <div key={idx} className="mt-1 text-yellow-300 font-bold leading-tight">
                                        {reason}
                                    </div>
                                ))}
                                <button
                                    onClick={disableTelphinCompatLayer}
                                    disabled={savingSettings || !telphinLegacyShutdownReadiness?.ready_for_disable || !telphinLegacyCompatEffectiveEnabled}
                                    className="mt-2 w-full py-1 rounded bg-emerald-600 text-white disabled:bg-gray-700 disabled:text-gray-500 text-[8px] font-black uppercase tracking-widest"
                                >
                                    {telphinLegacyCompatEffectiveEnabled ? 'SAFE DISABLE COMPAT' : 'COMPAT УЖЕ OFF'}
                                </button>
                            </div>
                        </div>
                        <div className="flex justify-between items-center">
                            <label className="text-[8px] font-black text-gray-500 uppercase">Мин длина (сек)</label>
                            <input
                                type="number"
                                value={minDuration}
                                onChange={(e) => setMinDuration(Number(e.target.value))}
                                className="w-10 bg-gray-800 border-none rounded px-1 py-0.5 text-[10px] font-bold text-white text-right"
                            />
                        </div>
                        <button
                            onClick={saveSettings}
                            disabled={savingSettings}
                            aria-busy={savingSettings || undefined}
                            className="w-full py-1 bg-blue-600 rounded text-[8px] font-black uppercase disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {savingSettings ? 'СОХРАНЯЕМ…' : 'СОХРАНИТЬ'}
                        </button>
                    </div>
                    <div className="pt-2 border-t border-gray-800">
                        <button
                            onClick={refreshPriorities}
                            disabled={refreshingPriorities}
                            className="w-full py-1.5 bg-white/10 hover:bg-white hover:text-gray-900 rounded-lg text-[8px] font-black uppercase tracking-widest transition-all"
                        >
                            {refreshingPriorities ? '...' : '⚡️ ПРИОРИТЕТЫ'}
                        </button>
                    </div>
                </div>

            </div>

            {/* Modal - same as before but maybe smaller fonts */}
            {showTranscriptionModal && transcriptionDetails && (
                <div className="fixed inset-0 bg-black/70 backdrop-blur-md z-[100] flex items-center justify-center p-4 text-[10px]" onClick={() => setShowTranscriptionModal(false)}>
                    <div className="bg-white rounded-3xl shadow-2xl w-full max-w-4xl max-h-[85vh] overflow-hidden flex flex-col" onClick={e => e.stopPropagation()}>
                        <div className="p-5 flex items-center justify-between border-b border-gray-50">
                            <h1 className="text-lg font-black text-gray-900 tracking-tighter uppercase">Очередь Транскрибации</h1>
                            <button onClick={() => setShowTranscriptionModal(false)} className="text-gray-400 hover:text-black font-bold">✕</button>
                        </div>
                        <div className="flex-1 overflow-y-auto p-5 grid grid-cols-1 lg:grid-cols-3 gap-6">
                            <div className="space-y-2">
                                <h4 className="font-black text-purple-600 uppercase">В очереди ({transcriptionDetails.queue.length})</h4>
                                {transcriptionDetails.queue.slice(0, 15).map((item) => (
                                    <div key={item.id} className="p-2 border border-gray-50 rounded-lg flex justify-between items-center">
                                        <span className="font-black text-gray-800">#{item.order?.number || '??'}</span>
                                        <span className="text-gray-400 font-bold">{item.duration} сек</span>
                                    </div>
                                ))}
                            </div>
                            <div className="space-y-2">
                                <h4 className="font-black text-blue-600 uppercase">В обработке ({transcriptionDetails.processing.length})</h4>
                                {transcriptionDetails.processing.slice(0, 15).map((item) => (
                                    <div key={item.id} className="p-2 border border-gray-50 rounded-lg flex justify-between items-center text-blue-600">
                                        <span className="font-black">#{item.order?.number || '??'}</span>
                                        <span className="font-bold">PROCESSING</span>
                                    </div>
                                ))}
                            </div>
                            <div className="space-y-2">
                                <h4 className="font-black text-green-600 uppercase">Готово ({transcriptionDetails.completed.length})</h4>
                                {transcriptionDetails.completed.slice(0, 15).map((item) => (
                                    <div key={item.id} className="p-2 border border-gray-50 rounded-lg flex justify-between items-center text-green-600">
                                        <span className="font-black">#{item.order?.number || '??'}</span>
                                        <span className="font-bold">ГОТОВО</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
        </div>
    );
}

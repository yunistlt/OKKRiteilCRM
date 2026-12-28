/** Заказы, переданные Семёну и Василисе из «Моего дня»: письмо или подготовка звонка. Логика — lib/sales-rop/delegate.ts. */
import { NextRequest, NextResponse } from 'next/server';
import { isCronHeaderAuthorized } from '@/lib/cron-auth';
import { claimSystemJobs, completeSystemJob, failSystemJob, isSystemJobsPipelineRuntimeEnabled } from '@/lib/system-jobs';
import { recordWorkerFailure, recordWorkerSuccess } from '@/lib/system-worker-state';
import { processDelegate } from '@/lib/sales-rop/delegate';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const WORKER_KEY = 'system_jobs.order_delegate';
/** Утром приходят сразу десятками: пять заказов за две минуты — 150 в час. */
const BATCH = 5;

export async function GET(req: NextRequest) {
    if (!isCronHeaderAuthorized(req)) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    try {
        if (!(await isSystemJobsPipelineRuntimeEnabled())) return NextResponse.json({ ok: true, status: 'disabled' });
        const claimed = await claimSystemJobs({
            workerId: `order-delegate:${Date.now()}`,
            jobTypes: ['order_delegate'],
            limit: BATCH,
            lockSeconds: 360,
            maxProcessing: BATCH,
            concurrencyKey: WORKER_KEY,
        });
        const results = await Promise.all((claimed as any[]).map(async (job) => {
            try {
                const r = await processDelegate(Number(job.payload?.delegateId));
                if (r.status === 'wait') await failSystemJob(job.id, r.text, 120);
                else await completeSystemJob(job.id, r);
                return r.text;
            } catch (e: any) {
                await failSystemJob(job.id, String(e?.message ?? e), 120);
                return 'сбой';
            }
        }));
        await recordWorkerSuccess(WORKER_KEY, { processed: claimed.length });
        return NextResponse.json({ ok: true, processed: claimed.length, results });
    } catch (e: any) {
        await recordWorkerFailure(WORKER_KEY, e?.message ?? String(e));
        return NextResponse.json({ ok: false, error: e?.message ?? String(e) }, { status: 500 });
    }
}

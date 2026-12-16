/** Заявки на письмо, поданные раньше, чем разговор пришёл из Телфина. Логика — lib/own-crm/dev-letter.ts. */
import { NextRequest, NextResponse } from 'next/server';
import { isCronHeaderAuthorized } from '@/lib/cron-auth';
import { claimSystemJobs, completeSystemJob, failSystemJob, isSystemJobsPipelineRuntimeEnabled } from '@/lib/system-jobs';
import { recordWorkerFailure, recordWorkerSuccess } from '@/lib/system-worker-state';
import { sendDevLetter, type DevLetterJob } from '@/lib/own-crm/dev-letter';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const WORKER_KEY = 'system_jobs.dev_letter';

export async function GET(req: NextRequest) {
    if (!isCronHeaderAuthorized(req)) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    try {
        if (!(await isSystemJobsPipelineRuntimeEnabled())) return NextResponse.json({ ok: true, status: 'disabled' });
        const claimed = await claimSystemJobs({
            workerId: `dev-letter:${Date.now()}`,
            jobTypes: ['dev_letter'],
            limit: 1,
            lockSeconds: 360,
            maxProcessing: 1,
            concurrencyKey: WORKER_KEY,
        });
        const results: string[] = [];
        for (const job of claimed) {
            try {
                const r = await sendDevLetter(job.payload as DevLetterJob);
                // Отказ по делу (просят счёт, нет такого товара) повторять незачем — причина видна в карточке.
                if (!r.ok && r.code === 'wait') await failSystemJob(job.id, r.reason, 120);
                else await completeSystemJob(job.id, r);
                results.push(r.ok ? 'ушло' : r.code ?? 'отказ');
            } catch (e: any) {
                await failSystemJob(job.id, String(e?.message ?? e), 120);
                results.push('сбой');
            }
        }
        await recordWorkerSuccess(WORKER_KEY, { processed: claimed.length });
        return NextResponse.json({ ok: true, processed: claimed.length, results });
    } catch (e: any) {
        await recordWorkerFailure(WORKER_KEY, e?.message ?? String(e));
        return NextResponse.json({ ok: false, error: e?.message ?? String(e) }, { status: 500 });
    }
}

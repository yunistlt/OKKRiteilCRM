import { NextRequest, NextResponse } from 'next/server';
import { supabase } from '@/utils/supabase';
import { callKey, recordingsByCallId } from '@/lib/calls/recordings';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const limit = parseInt(req.nextUrl.searchParams.get('limit') || '20');
    const offset = parseInt(req.nextUrl.searchParams.get('offset') || '0');

    // Получаем входящие звонки
    const incomingPromise = supabase
      .from('incoming_calls')
      .select('id, call_sid, from_number, duration_seconds, status, created_at')
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    // Получаем исходящие звонки
    const outgoingPromise = supabase
      .from('outgoing_calls')
      .select('id, call_sid, phone_number, duration_seconds, status, created_at')
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    const [incomingResult, outgoingResult] = await Promise.all([
      incomingPromise,
      outgoingPromise,
    ]);

    if (incomingResult.error) throw incomingResult.error;
    if (outgoingResult.error) throw outgoingResult.error;

    // Объединяем и сортируем по времени
    const allCalls = [
      ...(incomingResult.data || []).map((call: any) => ({
        id: call.id,
        direction: 'incoming' as const,
        callSid: call.call_sid,
        contactPhone: call.from_number,
        duration: call.duration_seconds,
        status: call.status,
        createdAt: call.created_at,
      })),
      ...(outgoingResult.data || []).map((call: any) => ({
        id: call.id,
        direction: 'outgoing' as const,
        callSid: call.call_sid,
        contactPhone: call.phone_number,
        duration: call.duration_seconds,
        status: call.status,
        createdAt: call.created_at,
      })),
    ].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    const page = allCalls.slice(0, limit);
    const recordings = await recordingsByCallId(page.map((call) => call.callSid));

    return NextResponse.json({
      success: true,
      calls: page.map(({ callSid, ...call }) => ({ ...call, recordingUrl: recordings.get(callKey(callSid)) ?? null })),
      total: allCalls.length,
    });
  } catch (error) {
    console.error('Failed to fetch call history:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch history' },
      { status: 500 }
    );
  }
}

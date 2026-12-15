import { NextRequest, NextResponse } from 'next/server';
import { bestEffortInsertOutgoingLegacyCall } from '@/lib/telphin-legacy-compat';
import { upsertCanonicalTelphinCall } from '@/lib/telphin-webhook-sync';
import { initiateManagerOutgoingCall } from '@/lib/telphin';
import { broadcastCallEvent } from '@/lib/call-broadcast';
import { actorName, bindCallToClient } from '@/lib/client-contact';
import { bindCallToOrder, chooseOrderForCall } from '@/lib/call-binding';
import { getSession } from '@/lib/auth';
import { OwnPhoneProblem, recordRefusedCall } from '@/lib/calls/own-phone';
import { clientDevCallOnlyFromClient } from '@/lib/own-crm/client-dev-guard';

export const dynamic = 'force-dynamic';

// TELPHIN_MOCK_MODE здесь СОЗНАТЕЛЬНО не читается: менеджер нажал «Позвонить» —
// значит хочет реального звонка. Так же поступает воркер обратного звонка.
// Демо-режим остаётся только там, где звонить физически нечем — нет ключей.
const hasTelphinCredentials = Boolean(
  (process.env.TELPHIN_APP_KEY || process.env.TELPHIN_CLIENT_ID) &&
  (process.env.TELPHIN_APP_SECRET || process.env.TELPHIN_CLIENT_SECRET)
);
const shouldMock = !hasTelphinCredentials;
const mockReason = shouldMock
  ? 'Ключи Телфина не заданы — звонок не совершается, включён демо-режим'
  : undefined;

export async function POST(req: NextRequest) {
  try {
    const {
      phoneNumber,
      managerId,
      orderId,
      // Звонок из карточки клиента: привязываем к клиенту, а не к заказу.
      clientId,
      simulateError = false,
      mockErrorMessage,
    } = await req.json();

    if (!phoneNumber || !managerId) {
      return NextResponse.json(
        { error: 'Missing required fields' },
        { status: 400 }
      );
    }

    const session = await getSession().catch(() => null);
    const deny = clientDevCallOnlyFromClient(session, { orderId, clientId });
    if (deny) return deny;

    let callSid: string;
  const normalizedManagerId = parseInt(String(managerId), 10);
  const normalizedOrderId = orderId ? parseInt(String(orderId), 10) : null;
  const normalizedClientId = !normalizedOrderId && clientId ? parseInt(String(clientId), 10) : null;

    if (shouldMock) {
      if (simulateError) {
        return NextResponse.json(
          { error: mockErrorMessage || 'Telphin mock error: failed to initiate call', mock: true },
          { status: 500 }
        );
      }

      callSid = `mock-${Date.now()}`;
    } else {
      const result = await initiateManagerOutgoingCall({
        managerId: normalizedManagerId,
        targetPhone: phoneNumber,
      });

      /**
       * Идентификатор звонка приводим к верхнему регистру.
       *
       * Телфин в истории звонков отдаёт `call_uuid` прописными, а на набор из
       * карточки возвращает те же 32 знака строчными. Из-за этого один
       * разговор ложился в базу ДВУМЯ строками: наша — с номером заказа, но
       * без длительности и записи, и телфинская — с записью, но без заказа.
       * Привязка к заказу терялась, и звонок уходил в матчинг по телефону
       * (вскрыто 05.10.2026 на заказе 39775).
       */
      callSid = String(result.callId).toUpperCase();
    }

    const initiatedAt = new Date().toISOString();
    let trackingWarning: string | null = null;

    try {
      await upsertCanonicalTelphinCall({
        callId: callSid,
        direction: 'outgoing',
        fromNumber: `manager:${normalizedManagerId}`,
        toNumber: phoneNumber,
        startedAt: initiatedAt,
        status: 'initiated',
        payload: {
          call_id: callSid,
          status: 'initiated',
          initiated_at: initiatedAt,
          manager_id: normalizedManagerId,
          order_id: normalizedOrderId,
          client_id: normalizedClientId,
          phone_number: phoneNumber,
          mock: shouldMock,
        },
        syncSource: 'manual_call_initiate',
      });
    } catch (trackingError) {
      trackingWarning = 'canonical_call_tracking_failed';
      console.error('Failed to track initiated call in raw_telphin_calls:', trackingError);
    }

    /**
     * Звонок из карточки клиента — разговор с компанией, а не по заказу
     * (Андрей 11.12.2026). Привязку пишем вместе с набором: потом угадывать
     * не придётся. Без привязки звонок не засчитается задаче развития, поэтому
     * сбой здесь — ошибка, а не предупреждение.
     */
    /**
     * Звонок из карточки заказа — привязываем к этому заказу сразу при наборе
     * (`okk_card`). Раньше номер заказа сюда приходил и терялся: синк Телфина
     * перезаписывал строку звонка, а автопривязка по телефону отказывала, если
     * у клиента два открытых заказа. Итог — разговор был, а «Мой день» его не
     * видел и не пускал «Дальше» (Матвеева, заказ 900825, 14.12.2026).
     * Строки звонка в базе может не оказаться (сбой выше) — тогда кладём выбор
     * заказа, его перенесёт в привязку разбор звонка (`bindCallStrict`).
     */
    if (normalizedOrderId && !shouldMock) {
      const by = actorName(session?.user);
      try {
        await bindCallToOrder({
          callId: callSid,
          orderId: normalizedOrderId,
          method: 'okk_card',
          reason: 'Набран из карточки заказа',
          by,
        });
      } catch (bindError) {
        console.error('Звонок из заказа: прямая привязка не удалась, кладём выбор заказа:', bindError);
        await chooseOrderForCall({ callId: callSid, orderId: normalizedOrderId, by });
      }
    }

    if (normalizedClientId) {
      await bindCallToClient({
        callId: callSid,
        clientId: normalizedClientId,
        managerId: normalizedManagerId,
        phone: String(phoneNumber),
        by: actorName(session?.user),
      });
    }

    await bestEffortInsertOutgoingLegacyCall({
      callId: callSid,
      orderId: normalizedOrderId,
      managerId: normalizedManagerId,
      phoneNumber,
      status: 'initiated',
      createdAt: initiatedAt,
    });

    broadcastCallEvent({
      type: 'call_initiated',
      callId: callSid,
      data: {
        phone: phoneNumber,
        order_id: normalizedOrderId,
        manager_id: normalizedManagerId,
        status: 'initiated',
        mock: shouldMock,
      },
    });

    return NextResponse.json({
      success: true,
      callSid,
      status: shouldMock ? 'mock_initiated' : 'initiated',
      timestamp: new Date().toISOString(),
      mock: shouldMock,
      mockReason,
      trackingWarning,
    });
  } catch (error) {
    /**
     * Телефон менеджера не в сети — это не сбой ОКК, а понятный отказ. До
     * 15.12.2026 он уходил кодом 500 без причины в журнале, и пять таких
     * отказов за утро нельзя было разобрать.
     */
    if (error instanceof OwnPhoneProblem) {
      await recordRefusedCall(error.extension, error.message).catch((e) => {
        console.error('[calls] отказ телефона не записан:', e?.message);
      });
      return NextResponse.json({ error: error.message }, { status: 409 });
    }

    console.error('Call initiation error:', error);

    let errorMessage = 'Failed to initiate call';
    let errorDetails: unknown = undefined;

    const axiosError = error as {
      isAxiosError?: boolean;
      response?: { data?: any };
      message?: string;
    };

    if (axiosError?.isAxiosError) {
      errorDetails = axiosError.response?.data;

      if (typeof axiosError.response?.data === 'string') {
        errorMessage = axiosError.response.data;
      } else if (axiosError.response?.data?.error) {
        errorMessage =
          typeof axiosError.response.data.error === 'string'
            ? axiosError.response.data.error
            : JSON.stringify(axiosError.response.data.error);
      } else if (axiosError.response?.data?.message) {
        errorMessage = axiosError.response.data.message;
      } else if (axiosError.message) {
        errorMessage = axiosError.message;
      }
    } else if (error instanceof Error) {
      errorMessage = error.message;
    }

    return NextResponse.json(
      { error: errorMessage, details: errorDetails },
      { status: 500 }
    );
  }
}

/**
 * Учебный звонок в браузере: микрофон → сервер голоса, голос клиента → динамик.
 *
 * Звук — 16 бит, 8 кГц, кадрами по 20 мс: так говорит движок Василисы
 * (`ops/voicebot/live.py`). Пересчёт частоты и воспроизведение — в звуковом
 * потоке браузера, поэтому занятая страница разговор не рвёт.
 */
const RATE = 8000;
const FRAME = 160;

const WORKLET = `
class TrainerCall extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / ${RATE};
    this.sum = 0; this.n = 0; this.at = 0;
    this.out = new Int16Array(${FRAME}); this.len = 0;
    this.queue = []; this.pos = 0; this.prev = 0;
    this.port.onmessage = (e) => { this.queue.push(new Int16Array(e.data)); if (this.queue.length > 250) this.queue.shift(); };
  }
  next() {
    if (!this.queue.length) return 0;
    const f = this.queue[0];
    const i = Math.floor(this.pos), k = this.pos - i;
    const a = f[i], b = i + 1 < f.length ? f[i + 1] : (this.queue[1] ? this.queue[1][0] : a);
    this.pos += 1 / this.step;
    if (this.pos >= f.length) { this.pos -= f.length; this.queue.shift(); }
    return (a + (b - a) * k) / 32768;
  }
  process(inputs, outputs) {
    const mic = inputs[0] && inputs[0][0];
    if (mic) for (let i = 0; i < mic.length; i++) {
      this.sum += mic[i]; this.n++; this.at++;
      if (this.at >= this.step) {
        this.at -= this.step;
        this.out[this.len++] = Math.max(-1, Math.min(1, this.sum / this.n)) * 32767;
        this.sum = 0; this.n = 0;
        if (this.len === ${FRAME}) { this.port.postMessage(this.out.slice().buffer); this.len = 0; }
      }
    }
    const speaker = outputs[0] && outputs[0][0];
    if (speaker) for (let i = 0; i < speaker.length; i++) speaker[i] = this.next();
    return true;
  }
}
registerProcessor('trainer-call', TrainerCall);
`;

export type VoiceCall = { hangUp: () => void };

/** Разрешение на микрофон. Спрашиваем до начала попытки, чтобы отказ её не потратил. */
export async function openMicrophone(): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Браузер не даёт доступ к микрофону. Откройте ОКК в Chrome.');
    try {
        return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch {
        throw new Error('Нет доступа к микрофону. Подключите гарнитуру и разрешите микрофон в адресной строке браузера.');
    }
}

export async function startVoiceCall(params: {
    url: string;
    ticket: string;
    mic: MediaStream;
    onAnswer: () => void;
    /** Звонок кончился. error — если не состоялся. */
    onEnd: (error: string | null) => void;
}): Promise<VoiceCall> {
    const ctx = new AudioContext();
    const code = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    let ended = false;
    let answered = false;
    let ws: WebSocket | null = null;

    const end = (error: string | null) => {
        if (ended) return;
        ended = true;
        params.mic.getTracks().forEach((t) => t.stop());
        void ctx.close().catch(() => {});
        if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
        params.onEnd(error);
    };

    try {
        await ctx.resume();
        await ctx.audioWorklet.addModule(code);
    } catch {
        end('Браузер не смог включить звук. Обновите страницу и попробуйте ещё раз.');
        return { hangUp: () => {} };
    } finally {
        URL.revokeObjectURL(code);
    }

    const node = new AudioWorkletNode(ctx, 'trainer-call');
    ctx.createMediaStreamSource(params.mic).connect(node);
    node.connect(ctx.destination);

    ws = new WebSocket(params.url);
    ws.binaryType = 'arraybuffer';
    const socket = ws;
    const noAnswer = setTimeout(() => { if (!answered) end('Клиент не ответил: голосовой сервер недоступен. Попробуйте через минуту.'); }, 20_000);
    socket.onopen = () => socket.send(JSON.stringify({ ticket: params.ticket }));
    socket.onmessage = (e) => {
        if (typeof e.data !== 'string') { node.port.postMessage(e.data, [e.data]); return; }
        const msg = JSON.parse(e.data) as { type: string; message?: string };
        if (msg.type === 'ready') { answered = true; clearTimeout(noAnswer); params.onAnswer(); }
        if (msg.type === 'end') end(null);
        if (msg.type === 'error') end(msg.message || 'Звонок не состоялся. Попробуйте ещё раз.');
    };
    socket.onclose = () => { clearTimeout(noAnswer); end(answered ? null : 'Звонок не состоялся: нет связи с голосовым сервером.'); };
    node.port.onmessage = (e) => { if (answered && socket.readyState === WebSocket.OPEN) socket.send(e.data as ArrayBuffer); };

    return { hangUp: () => end(null) };
}

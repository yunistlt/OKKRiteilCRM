#!/usr/bin/env python3
"""
okk-stt-worker — pull-режим для ОКК-CRM (домен okk.zmksoft.com, Vercel).

Зачем: Vercel (зарубеж) → РФ-сервер геоблокается (fetch failed). Направление развёрнуто —
наш STT-сервер САМ забирает задачи у ОКК и возвращает результат (исходящие из РФ работают).

Цикл: GET /api/stt/claim → скачать запись (Telphin, РФ-доступен) → локальный STT → POST /api/stt/result.
Распознавание ДЕЛЕГИРУЕТСЯ уже работающему STT-контейнеру по http://127.0.0.1:8000/transcribe
(одна модель large-v3, одна очередь — без второй копии модели в RAM).

Роли (Менеджер/Клиент):
  • СТЕРЕО (Телфин пишет оператора и клиента в 2 РАЗНЫХ канала): разбиваем запись на 2 моно-дорожки
    (ffmpeg channelsplit), транскрибируем КАЖДЫЙ канал отдельно С VAD (иначе whisper галлюцинирует
    в тишине пауз), отдаём сегменты с номером канала (channels:2). Кто из каналов оператор — решает
    ОКК по содержимому. Атрибуция реплик становится детерминированной, без угадывания по тексту.
  • МОНО (1 канал / псевдо-стерео — дубль моно в стерео-контейнере): как раньше — сырой text+segments,
    роли доразмечает ОКК (LLM). AMD — тоже на стороне ОКК.
См. docs/transcription/STT_STEREO_ROLES.md в репозитории ОКК.
"""
import os, time, re, subprocess, tempfile, requests

OKK_BASE      = os.environ.get("OKK_BASE", "https://okk.zmksoft.com")
WORKER_TOKEN  = os.environ.get("STT_WORKER_TOKEN", "")
LOCAL_STT     = os.environ.get("STT_LOCAL_URL", "http://127.0.0.1:8000")
STT_TOKEN     = os.environ.get("STT_TOKEN", "")
LIMIT         = int(os.environ.get("WORKER_LIMIT", "1"))

CLAIM_TIMEOUT    = 15
RESULT_TIMEOUT   = 30
DOWNLOAD_TIMEOUT = 120
STT_TIMEOUT      = int(os.environ.get("STT_TIMEOUT_S", "1800"))
# Разностный сигнал L-R тише этого порога → каналы почти идентичны (моно в стерео-контейнере).
PSEUDO_STEREO_DB = float(os.environ.get("PSEUDO_STEREO_DB", "-50"))

HDR = {"X-Worker-Token": WORKER_TOKEN}


def log(*a):
    print(*a, flush=True)


def _post_transcribe(data, language, vad, wt):
    """Шлём байты аудио на локальный STT-контейнер, забираем text+segments.
    vad=True — включаем VAD (нужен для поканальной транскрибации: убирает тишину и галлюцинации)."""
    files = {"file": ("audio", data, "application/octet-stream")}
    form = {"language": language or "ru",
            "word_timestamps": ("true" if wt else "false"),
            "vad_filter": ("true" if vad else "false")}
    h = {"X-Auth-Token": STT_TOKEN} if STT_TOKEN else {}
    r = requests.post(f"{LOCAL_STT}/transcribe", files=files, data=form, headers=h, timeout=STT_TIMEOUT)
    r.raise_for_status()
    j = r.json()
    text = (j.get("text") or "").strip()
    # Время слов отдаём в ОКК: по паузам между словами там режутся реплики (lib/stereo-roles.ts).
    segs = [{"start": s.get("start"), "end": s.get("end"), "text": s.get("text"),
             **({"words": s["words"]} if s.get("words") else {})}
            for s in (j.get("segments") or [])]
    return text, segs


def transcribe_mono(data, language):
    """Моно-путь — как раньше: без VAD, сырой text+segments (роли доразметит ОКК)."""
    return _post_transcribe(data, language, vad=False, wt=False)


def transcribe_channel(path, language):
    """Один канал стерео-записи → с VAD (обязательно, иначе галлюцинации в паузах)."""
    with open(path, "rb") as f:
        data = f.read()
    return _post_transcribe(data, language, vad=True, wt=True)


def ffprobe_channels(path):
    """Число аудиоканалов записи (2 → стерео-путь, иначе моно)."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "a:0",
             "-show_entries", "stream=channels",
             "-of", "default=noprint_wrappers=1:nokey=1", path],
            capture_output=True, text=True, timeout=30)
        return int((out.stdout or "").strip().split("\n")[0])
    except Exception as e:
        log("ffprobe channels error:", e)
        return 1


def diff_mean_db(path):
    """Средний уровень разностного сигнала L-R (dB). Очень тихий → каналы идентичны (псевдо-стерео)."""
    try:
        out = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", path,
             "-af", "pan=mono|c0=c0-c1,volumedetect", "-f", "null", "-"],
            capture_output=True, text=True, timeout=90)
        m = re.search(r"mean_volume:\s*(-?[0-9.]+) dB", out.stderr or "")
        return float(m.group(1)) if m else 0.0
    except Exception as e:
        log("diff_mean_db error:", e)
        return 0.0  # не смогли измерить → считаем настоящим стерео (ОКК подстрахует)


def split_channel(src, ch, dst):
    """Выделить один канал (0=левый, 1=правый) в моно-дорожку."""
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", src,
         "-filter_complex", f"pan=mono|c0=c{ch}", dst],
        check=True, timeout=180)


def build_result(cid, data, lang):
    """Собирает тело для /api/stt/result. Стерео → channels:2 + segments с channel; иначе моно."""
    with tempfile.TemporaryDirectory() as td:
        src = os.path.join(td, "in.mp3")
        with open(src, "wb") as f:
            f.write(data)

        if ffprobe_channels(src) == 2:
            dmean = diff_mean_db(src)
            if dmean > PSEUDO_STEREO_DB:  # каналы различаются → настоящее стерео
                seg_all = []
                for ch in (0, 1):
                    dst = os.path.join(td, f"ch{ch}.wav")
                    split_channel(src, ch, dst)
                    _, segs = transcribe_channel(dst, lang)
                    for s in segs:
                        if s.get("start") is None:
                            continue
                        t = (s.get("text") or "").strip()
                        if not t:
                            continue
                        seg_all.append({"start": s["start"], "end": s.get("end"),
                                        "text": t, "channel": ch,
                                        **({"words": s["words"]} if s.get("words") else {})})
                # Говорил только один — тоже стерео: чей это канал, ОКК знает по карточке звонка.
                if seg_all:
                    return {"call_id": cid, "status": "done", "channels": 2, "segments": seg_all}
                log("stereo empty → mono fallback", cid)
            else:
                log(f"pseudo-stereo (dmean={dmean:.1f} dB) → mono", cid)

    # моно-путь (1 канал / псевдо-стерео / односторонний стерео)
    text, segs = transcribe_mono(data, lang)
    return {"call_id": cid, "status": "done", "text": text, "segments": segs}


def post_result(body):
    """Идемпотентно: ретраим POST с экспоненциальным backoff на сетевых/5xx ошибках."""
    for attempt in range(5):
        try:
            r = requests.post(f"{OKK_BASE}/api/stt/result", json=body, headers=HDR, timeout=RESULT_TIMEOUT)
            if r.status_code == 401:
                log("result 401 — проверь STT_WORKER_TOKEN")
            if r.status_code < 500:
                return r.status_code
        except requests.RequestException as e:
            log("result POST error:", e)
        time.sleep(2 ** attempt)
    return None


def handle(call):
    cid = call.get("call_id")
    url = call.get("recording_url")
    lang = call.get("language", "ru")
    if not cid:
        return
    if not url:
        post_result({"call_id": cid, "status": "error", "error": "no recording_url"})
        return
    log("start", cid, f"dur={call.get('duration_sec')}s")
    # 1) скачать запись
    try:
        a = requests.get(url, timeout=DOWNLOAD_TIMEOUT)
        a.raise_for_status()
        data = a.content
        if not data:
            raise RuntimeError("empty recording")
    except Exception as e:
        log("download error", cid, e)
        post_result({"call_id": cid, "status": "error", "error": f"download: {str(e)[:180]}"})
        return
    # 2) транскрибация (стерео-роли по каналам, иначе моно)
    try:
        body = build_result(cid, data, lang)
    except Exception as e:
        log("stt error", cid, e)
        post_result({"call_id": cid, "status": "error", "error": f"stt: {str(e)[:180]}"})
        return
    # 3) вернуть результат
    st = post_result(body)
    kind = "stereo" if body.get("channels") == 2 else "mono"
    n = len(body.get("segments") or [])
    log("done", cid, kind, n, "segs ->", st)


def loop():
    if not WORKER_TOKEN:
        log("STT_WORKER_TOKEN пуст — заполни /root/stt/worker.env и перезапусти сервис.")
    while True:
        try:
            r = requests.get(f"{OKK_BASE}/api/stt/claim", params={"limit": LIMIT},
                             headers=HDR, timeout=CLAIM_TIMEOUT)
            if r.status_code == 401:
                log("claim 401 — неверный/пустой STT_WORKER_TOKEN, sleep 30s")
                time.sleep(30)
                continue
            r.raise_for_status()
            calls = r.json().get("calls", [])
        except requests.RequestException as e:
            log("claim error:", e)
            time.sleep(5)
            continue
        if not calls:
            time.sleep(4)
            continue
        for c in calls:
            handle(c)


if __name__ == "__main__":
    loop()

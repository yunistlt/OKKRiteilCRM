#!/usr/bin/env python3
"""Домашняя копия ФАЙЛОВ ОКК (Supabase Storage): документы, вложения, записи звонков.

Зачем: копия базы (okk-backup-pull.sh) хранит только ссылки на файлы. Пропадёт аккаунт
Supabase — база восстановится, а договоры и записи нет. Андрей, 05.12.2026: «качаем и документы».

Как: дом сам тянет файлы по S3-протоколу Supabase отдельным ключом (Storage → S3 access keys),
без пароля от базы; ключ отзывается в панели, не ломая приложение. Только стандартная
библиотека Python (на домашней Ubuntu нет rclone/boto3 и нет sudo).

Правила:
- качает только то, чего дома нет или что изменилось по размеру — первый раз ~35 ГБ, дальше минуты;
- дома НИЧЕГО не удаляет: удалённый в ОКК файл остаётся в копии (от этого копия и защищает);
- файл пишется в .part и получает имя только целиком — обрыв не оставит «полфайла»;
- обрыв связи → повтор с паузой; итог и ошибки — в журнал, оттуда их берёт сводка backup-status.py;
- файл удалили в ОКК, пока шла закачка (404), — не ошибка; но больше GONE_MAX таких за раз — ошибка.

Настройки — ~/.okk-files.env (права 600):
  OKK_S3_ENDPOINT=https://<проект>.supabase.co/storage/v1/s3
  OKK_S3_REGION=<регион из панели>
  OKK_S3_KEY_ID=…  OKK_S3_SECRET=…
cron дома: 15 21 * * * $HOME/okk-files-pull.py   (после копии базы в 21:00, до цепочки 1Gb в 03:15)
"""
import datetime, fcntl, hashlib, hmac, os, sys, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

HOME = os.path.expanduser('~')
DIR = os.environ.get('OKK_FILES_DIR', os.path.join(HOME, 'okk-backups', 'files'))
LOG = os.path.join(DIR, 'ЖУРНАЛ.log')
TRIES = int(os.environ.get('OKK_FILES_TRIES', '20'))
# 4 потока: по одному файлу 0,44 с × 80 тыс. ≈ 10 ч (замер 23.12.2026); больше не ставим — хранилище рабочее
GONE, GONE_MAX = -1, 10      # метка «файл исчез» и сколько таких за раз считаем обычным делом
THREADS = int(os.environ.get('OKK_FILES_THREADS', '4'))


def load_env(path):
    env = {}
    if os.path.exists(path):
        for line in open(path, encoding='utf-8'):
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                k, v = line.split('=', 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


CFG = load_env(os.path.join(HOME, '.okk-files.env'))


def log(msg):
    os.makedirs(DIR, exist_ok=True)
    with open(LOG, 'a', encoding='utf-8') as f:
        f.write(f"{datetime.datetime.now():%Y-%m-%d %H:%M:%S} {msg}\n")


def alarm(msg):
    # в Telegram отсюда не пишем: одно сообщение в день обо всех бэкапах шлёт backup-status.py (Андрей, 24.12.2026)
    log('АВАРИЯ: ' + msg)


# ---- подпись запросов S3 (AWS Signature V4), без внешних библиотек ----
def _sign(key, msg):
    return hmac.new(key, msg.encode(), hashlib.sha256).digest()


def s3_request(path, query=None):
    """GET к S3 Supabase. path — '/bucket/ключ' (не закодирован). Возвращает ответ urllib."""
    ep = urllib.parse.urlparse(CFG['OKK_S3_ENDPOINT'].rstrip('/'))
    region, key_id, secret = CFG['OKK_S3_REGION'], CFG['OKK_S3_KEY_ID'], CFG['OKK_S3_SECRET']
    uri = ep.path + urllib.parse.quote(path, safe='/-_.~')
    q = '&'.join(f"{urllib.parse.quote(k, safe='-_.~')}={urllib.parse.quote(str(v), safe='-_.~')}"
                 for k, v in sorted((query or {}).items()))
    now = datetime.datetime.now(datetime.timezone.utc)
    amz, day = now.strftime('%Y%m%dT%H%M%SZ'), now.strftime('%Y%m%d')
    ph = hashlib.sha256(b'').hexdigest()
    hdr = {'host': ep.netloc, 'x-amz-content-sha256': ph, 'x-amz-date': amz}
    signed = ';'.join(sorted(hdr))
    canon = '\n'.join(['GET', uri, q, ''.join(f'{k}:{hdr[k]}\n' for k in sorted(hdr)), signed, ph])
    scope = f'{day}/{region}/s3/aws4_request'
    sts = '\n'.join(['AWS4-HMAC-SHA256', amz, scope, hashlib.sha256(canon.encode()).hexdigest()])
    k = _sign(_sign(_sign(_sign(('AWS4' + secret).encode(), day), region), 's3'), 'aws4_request')
    sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
    h = {'x-amz-content-sha256': ph, 'x-amz-date': amz,
         'Authorization': f'AWS4-HMAC-SHA256 Credential={key_id}/{scope}, SignedHeaders={signed}, Signature={sig}'}
    url = f'{ep.scheme}://{ep.netloc}{uri}' + (f'?{q}' if q else '')
    return urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=300)


def retry(what, fn):
    for n in range(1, TRIES + 1):
        try:
            return fn()
        except urllib.error.HTTPError as e:
            if e.code in (400, 403, 404):          # ключ/права/нет файла — повтор не поможет
                raise
            err = f'HTTP {e.code}'
        except Exception as e:                     # обрыв связи, таймаут
            err = f'{type(e).__name__}: {e}'
        log(f'  {what}: {err}, попытка {n} — повтор через минуту')
        time.sleep(60)
    raise RuntimeError(f'{what}: не вышло за {TRIES} попыток')


NS = {'s': 'http://s3.amazonaws.com/doc/2006-03-01/'}


def xml_find(el, tag):
    r = el.find(f's:{tag}', NS)
    return r if r is not None else el.find(tag)


def xml_all(el, tag):
    return el.findall(f's:{tag}', NS) or el.findall(tag)


def buckets():
    root = ET.fromstring(retry('список бакетов', lambda: s3_request('/').read()))
    return [xml_find(b, 'Name').text for b in xml_all(xml_find(root, 'Buckets'), 'Bucket')]


def objects(bucket):
    token = None
    while True:
        q = {'list-type': '2', 'max-keys': '1000'}
        if token:
            q['continuation-token'] = token
        root = ET.fromstring(retry(f'список {bucket}', lambda: s3_request(f'/{bucket}', q).read()))
        for c in xml_all(root, 'Contents'):
            yield xml_find(c, 'Key').text, int(xml_find(c, 'Size').text)
        t = xml_find(root, 'NextContinuationToken')
        if t is None or not t.text:
            return
        token = t.text


def download(bucket, key, size, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    part = dst + '.part'

    def go():
        with s3_request(f'/{bucket}/{key}') as r, open(part, 'wb') as f:
            while True:
                b = r.read(1 << 20)
                if not b:
                    break
                f.write(b)
        if os.path.getsize(part) != size:
            raise IOError(f'размер {os.path.getsize(part)} вместо {size}')
        os.replace(part, dst)

    retry(f'{bucket}/{key}', go)


def main():
    os.makedirs(DIR, exist_ok=True)
    lock = open(os.path.join(DIR, '.lock'), 'w')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log('уже идёт другой забор — выхожу')
        return 0
    miss = [k for k in ('OKK_S3_ENDPOINT', 'OKK_S3_REGION', 'OKK_S3_KEY_ID', 'OKK_S3_SECRET') if not CFG.get(k)]
    if miss:
        alarm('нет настроек в ~/.okk-files.env: ' + ', '.join(miss))
        return 1
    t0 = time.time()
    tot = new = new_b = err = gone = 0
    try:
        bl = buckets()
    except Exception as e:
        alarm(f'хранилище не отвечает: {e}')
        return 1
    log(f'старт: бакетов {len(bl)}')
    def one(b, key, size, dst):
        try:
            download(b, key, size, dst)
            return size
        except urllib.error.HTTPError as e:
            if e.code == 404:
                log(f'  {b}/{key}: удалён в ОКК, пока шла закачка')
                return GONE
            log(f'  ОШИБКА {b}/{key}: {e}')
            return None
        except Exception as e:
            log(f'  ОШИБКА {b}/{key}: {e}')
            return None

    for b in bl:
        jobs = []
        with ThreadPoolExecutor(THREADS) as ex:
            try:
                for key, size in objects(b):
                    tot += 1
                    parts = key.split('/')
                    if key.endswith('/'):              # «папка»-заглушка
                        continue
                    if '..' in parts or '' in parts:   # имя, которое нельзя положить в свою папку
                        err += 1
                        log(f'  ОШИБКА {b}/{key}: недопустимое имя')
                        continue
                    dst = os.path.join(DIR, b, *parts)
                    if os.path.exists(dst) and os.path.getsize(dst) == size:
                        continue
                    jobs.append(ex.submit(one, b, key, size, dst))
            except Exception as e:                     # список не дочитан — остальные папки всё равно качаем
                err += 1
                log(f'  ОШИБКА список {b}: {e}')
            log(f'  {b}: к скачиванию {len(jobs)}')
            res = [f.result() for f in jobs]
        lost = res.count(GONE)
        ok = [x for x in res if x is not None and x != GONE]
        gone += lost
        err += len(res) - len(ok) - lost
        new += len(ok); new_b += sum(ok)
        log(f'  {b}: новых {len(ok)} ({sum(ok) / 1048576:.0f} МБ)')
    if gone > GONE_MAX:                                # столько случайно не удаляют — разбираться человеку
        err += gone
    du = sum(os.path.getsize(os.path.join(p, f)) for p, _, fs in os.walk(DIR) for f in fs
             if not f.endswith('.part') and f not in ('ЖУРНАЛ.log', '.lock'))
    log(f'готово за {time.time() - t0:.2f} с: файлов в ОКК {tot}, скачано {new} ({new_b / 1048576:.0f} МБ), '
        f'дома всего {du / 1073741824:.1f} ГБ, ошибок {err}')
    if err:
        alarm(f'не скачалось файлов: {err} — подробности в {LOG}')
    return 1 if err else 0


if __name__ == '__main__':
    sys.exit(main())

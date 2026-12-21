#!/bin/bash
# Добавочный ВХОДЯЩИХ Василисы (владелец 21.12.2026): регистрируется на Телфине с этого сервера,
# и все звонки на него приходят сюда ([from-telphin] → [voicebot-in] в extensions.conf).
# Исходящая линия (setup-sip.sh, 108) остаётся без регистрации. Данные — из /root/voicebot/sip-in.env:
#   SIP_IN_LOGIN=12037*121
#   SIP_IN_PASSWORD=...
set -e
. /root/voicebot/sip-in.env
cat > /etc/asterisk/pjsip_telphin_in.conf <<CONF
[telphin-in-auth]
type=auth
auth_type=userpass
username=${SIP_IN_LOGIN}
password=${SIP_IN_PASSWORD}

[telphin-in-reg]
type=registration
transport=transport-udp
outbound_auth=telphin-in-auth
server_uri=sip:corp.telphin.ru
client_uri=sip:${SIP_IN_LOGIN}@corp.telphin.ru
contact_user=vasin
expiration=300
retry_interval=30
forbidden_retry_interval=120
max_retries=10000
CONF
chmod 600 /etc/asterisk/pjsip_telphin_in.conf /root/voicebot/sip-in.env
chown asterisk:asterisk /etc/asterisk/pjsip_telphin_in.conf
asterisk -rx "core reload" >/dev/null; sleep 5
asterisk -rx "pjsip show registrations"

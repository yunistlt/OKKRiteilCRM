#!/bin/bash
# Подключает добавочный Телфина к Asterisk — только для исходящих, без регистрации
# (входящие на добавочный остаются у его владельца). Данные — из /root/voicebot/sip.env:
#   SIP_LOGIN=12037*1xx
#   SIP_PASSWORD=...
set -e
. /root/voicebot/sip.env
cat > /etc/asterisk/pjsip_telphin.conf <<CONF
[telphin-auth]
type=auth
auth_type=userpass
username=${SIP_LOGIN}
password=${SIP_PASSWORD}

[telphin-aor]
type=aor
contact=sip:corp.telphin.ru:5060

[telphin]
type=endpoint
context=from-telphin
disallow=all
allow=alaw,ulaw
outbound_auth=telphin-auth
aors=telphin-aor
from_user=${SIP_LOGIN}
from_domain=corp.telphin.ru
direct_media=no
rtp_symmetric=yes
force_rport=yes
rewrite_contact=yes
acl=telphin-acl

[telphin-identify]
type=identify
endpoint=telphin
match=46.229.220.0/22
match=79.175.8.0/22

CONF
chmod 600 /etc/asterisk/pjsip_telphin.conf /root/voicebot/sip.env
chown asterisk:asterisk /etc/asterisk/pjsip_telphin.conf  # Asterisk работает не от root
asterisk -rx "core reload" >/dev/null; sleep 4
asterisk -rx "pjsip show endpoint telphin" | grep -E "Endpoint:|outbound_auth|from_user"
echo "Готово: бот звонит с этого добавочного без регистрации — входящие на него не перехватывает."

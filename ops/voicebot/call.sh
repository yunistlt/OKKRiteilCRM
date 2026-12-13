#!/bin/bash
# Пробный звонок бота: ./call.sh 79991234567
set -e
NUM="$1"; [ -n "$NUM" ] || { echo "номер?"; exit 1; }
F=$(mktemp /tmp/call.XXXX)
cat > "$F" <<CALL
Channel: PJSIP/${NUM}@telphin
MaxRetries: 0
WaitTime: 40
Context: voicebot
Extension: s
Priority: 1
Setvar: CALL_UUID=$(cat /proc/sys/kernel/random/uuid)
CALL
chown asterisk:asterisk "$F"; mv "$F" /var/spool/asterisk/outgoing/
echo "звоню $NUM"

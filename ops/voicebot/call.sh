#!/bin/bash
# Пробный звонок бота: ./call.sh +79991234567 или ./call.sh +421944000000
# Россия набирается как 7XXXXXXXXXX, заграница через Телфин — 810 + код страны.
set -e
RAW="$1"; [ -n "$RAW" ] || { echo "номер?"; exit 1; }
D=$(echo "$RAW" | tr -cd 0-9)
case "$D" in
  7??????????|8??????????) NUM="7${D: -10}" ;;
  810*) NUM="$D" ;;
  *) NUM="810$D" ;;
esac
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

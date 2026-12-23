#!/bin/bash
# Трубку сняли двое: кого запишет .peer. Без бота, Телфина и ОКК, бесплатно. Верный ответ: «sim ANSWER».
S=/var/spool/voicebot
rm -f $S/sim-both.*
head -c 80000 /dev/zero > $S/sim-both.whisper.sln   # подсказка — 5 с тишины
chown asterisk:asterisk $S/sim-both.whisper.sln
asterisk -rx "channel originate Local/s@vb-sim-both application Wait 14" >/dev/null
sleep 12
echo "$(cat $S/sim-both.peer 2>/dev/null) $(cat $S/sim-both.dial 2>/dev/null)"
sleep 6
rm -f $S/sim-both.*

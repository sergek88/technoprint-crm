# SSH-туннель до Telegram через зарубежный сервер: с РФ-хостинга api.telegram.org режется ТСПУ.
# Отдаёт SOCKS5 на :1080 только внутри сети compose (и на 127.0.0.1 хоста для backup.sh).
FROM alpine:3.20
RUN apk add --no-cache openssh-client
ENTRYPOINT ["ssh", "-N", "-D", "0.0.0.0:1080", "-o", "GatewayPorts=yes", \
  "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "ExitOnForwardFailure=yes", \
  "-o", "StrictHostKeyChecking=yes", "-o", "UserKnownHostsFile=/keys/known_hosts", \
  "-o", "IdentitiesOnly=yes", "-i", "/keys/id"]
# Куда ходить — user@host зарубежного сервера, задаётся TG_TUNNEL_TARGET в .env (см. docker-compose.yml).

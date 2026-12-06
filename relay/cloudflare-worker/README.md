# MORA Listen Together — Cloudflare Worker Relay

Лёгкий бесплатный relay-сервер для режима **Совместная комната (Listen Together)** через интернет без VPN, Radmin и открытия портов.  
Использует Cloudflare Workers + Durable Objects (`new_sqlite_classes`, поддерживается на бесплатном плане Cloudflare). Аудиофайлы через сервер не передаются — синхронизируются только метаданные трека, текущая секунда и общая очередь.

## Развёртывание за 1 минуту

```bash
cd relay/cloudflare-worker
npx wrangler login
npx wrangler deploy
```

После `wrangler deploy` скопируйте выданный URL вида `https://mora-listen-relay.<ваш-логин>.workers.dev` и вставьте его в **Настройки → Интеграции → Совместная комната → Адрес Relay-сервера** у себя и друзей.

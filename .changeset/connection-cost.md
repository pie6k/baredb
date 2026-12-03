---
"@clientdb/server": patch
---

Less CPU and memory per WebSocket connection. Recipients of the same actions at the same position share one packet, serialized and encoded once; deliveries run in place instead of through a promise per connection; positions are formatted once per entry. Connections no longer keep the hello's token and interest lists (the send callback's closure held them), and token strings are shared between connections. 20,000 connections: server heap 966 → 650 MB, RSS 1.58 GB → 0.8 GB, commit → visible p50 about 11–19 ms (saturated before).

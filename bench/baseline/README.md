# Legacy core baseline

`legacy-core.results.ndjson` was produced by `legacy-core.bench.ts` against the MobX-based
`@clientdb/core` at `main@4bbf58b` (Node 22, plain Node with no jsdom, `--expose-gc`).

| Rows | Create µs/row | Heap bytes/row | First indexed query | 100 indexed queries | 100 updates |
|---|---|---|---|---|---|
| 10,000 | 30.98 | 8,531 | 18.8 ms | 22.9 ms | 0.79 ms |
| 50,000 | 30.47 | 8,517 | 116.8 ms | 372.8 ms | 0.39 ms |
| 100,000 | 26.61 | 4,321* | 236.5 ms | 1,499.5 ms | 0.47 ms |

\* At 100k rows the heap delta is distorted by GC timing; the 10k and 50k figures are the reliable ones.

To reproduce:

```bash
git worktree add /tmp/legacy main && cd /tmp/legacy && yarn install
NS=10000,50000,100000 npx tsx --expose-gc <this repo>/bench/baseline/legacy-core.bench.ts
```

(The script imports the legacy core from `/agent/repos/clientdb/core/index`; adjust the path to the worktree.)

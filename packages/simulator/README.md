# @clientdb/simulator

A deterministic simulator of clientdb's sync protocol (the design in the project's `sync-architecture` spec). It
runs random access rules and random concurrent histories against an oracle, in one process:

- **Database:** transactions interleaved statement by statement, with row locks, foreign-key share locks, cascades,
  `ON CONFLICT`, primary-key changes, bulk statements, `TRUNCATE` and writes that bypass capture.
- **Server:** the capture queue with old and new routing values, the drain (coalescing, tokens, edge keys, addresses,
  bulk markers, viewer-token recomputes), log pruning and access-plan changes.
- **Clients:** `all` and `lazy` clients that connect, go offline, pull, load, evict and revalidate, each evaluating the
  access plan over its own copy.

At quiescence every client is compared with the oracle: no row or field it can't read (I1), every visible row of
its coverage present and current (I2), its tokens right (I3), and no content sent to a viewer who can't read it
(I4).

```bash
yarn sim --histories 10000000            # the full run, across worker threads
yarn sim --trace 1043                    # one history, step by step
yarn sim --variant noReplaySince         # a deliberately broken rule (src/variants.ts): must find violations
```

`test/simulator.test.ts` is the fast slice run with the other tests: every scripted scenario (`src/scenarios.ts`),
3,000 random histories, and each broken variant caught.

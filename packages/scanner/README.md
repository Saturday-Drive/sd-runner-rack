# @sdrr/scanner

`sdrr scan`: read-only discovery of candidate machines on the person's own network, ported from New0/deviceRack `packages/scanner`. Reports only; never connects with credentials or changes anything.

Milestone: M1 (docs/ROADMAP.md). Built: `src/scan.ts` (the scan itself, behind the person-at-a-terminal and not-in-CI guards in `src/guards.ts`), `src/lan.ts` (the neighbour table and a TCP/22 connect sweep of your own private subnets; address helpers in `src/net.ts`), `src/mdns.ts` (names), `src/format.ts` (the report). Tests: `npm test -w @sdrr/scanner`.

# API read performance

Two measurement rounds. The first, below this section, covers the four public documents. The second covers every GET route behind authentication.

## Round 2: every authenticated read

Local, synthetic, **not** a production claim. Base `e30f245d`; Bun 1.4.4, PostgreSQL 17, k6 2.4.0. Both revisions run at once in a network namespace with only loopback, each on its own copy of one database (same bytes, same planner statistics), pinned to separate cores. About 1.2 GB: 400 tenants, 25,000 sessions, 250,000 gateway requests in per-session bursts, 400,000 audit events. The measured tenant owns 4,000 sessions and 125,000 requests.

**Kept.** p50 / p95 / p99 in ms, two rounds each. A win needs the slower candidate round to beat the faster base round by more than 5% and by more than the gap between the base rounds.

| Read | Rate | Base | Candidate | p99 gain |
|---|---:|---|---|---:|
| `llm-catalog` | 2/s | 115/119/123, 115/121/142 | 8/12/15, 8/11/30 | 76% |
| `llm-catalog` | 20/s | 943/1432/1628, 938/1461/1713 (drops arrivals) | 8/9/13, 7/11/17 | 99% |
| `llm-catalog/providers` | 2/s | 115/127/131, 114/117/121 | 8/13/20, 8/10/13 | 84% |
| `runtime-assets/managed-skills` | 20/s | 34/40/57, 33/36/43 | 3/5/12, 3/14/19 | 55% |
| `openapi.json` | 20/s | 45/49/62, 43/45/47 | 1.5/2/3, 1/2/4 | 91% |
| `gateway/sessions` | 6/s | 258/279/291, 253/262/285 | 145/159/166, 143/148/157 | 42% |
| `gateway/series` | 6/s | 239/250/255, 233/237/241 | 126/133/143, 123/126/143 | 41% |
| `gateway/overview` | 6/s | 86/104/134, 81/96/105 | 45/53/59, 44/55/64 | 39% |
| `gateway/breakdown` | 6/s | 91/101/121, 87/92/112 | 50/58/70, 50/55/68 | 37% |
| `usage/cost-summary` | 1/s | 209/222/228, 205/210/216 | 118/126/133, 117/130/137 | 37% |
| `usage/session-costs` | 1/s | 129/149/157, 128/157/185 | 68/87/96, 65/86/101 | 35% |
| `usage/cost-by-project` | 1/s | 63/71/90, 63/71/96 | 56/70/78, 54/64/80 | not confirmed, see below |

The last two were measured later, on base `8f452f75`, with 241 requests a round.

**Repeated on the same cores**, 2026-12-23, 4 alternating rounds a version. The table above, and the first session search table, come from runs with each version on its own cores, which can move p99 by itself. The other ten rows were not repeated; their gains are 37% and more. Ranges of the rounds in ms:

| Read | Database | p50 | p99 | Verdict |
|---|---|---|---|---|
| session search, sidebar, 1/s | same machine | 1259-1269 to 610-623 | 1326-1372 to 651-686 | 48%, confirmed |
| `usage/session-costs`, 8/s, 15 people | same machine | 137-438 to 64-66 | 321-591 to 88-95 | faster; the base was saturated, no percentage |
| | 4.2 ms away | 501-517 to 89-91 | 591-615 to 131-138 | faster; the base refused 10 to 13% with 429 |
| `usage/cost-by-project`, 8/s, 15 people | same machine | 63 to 54-56 | 84-96 to 78-83 | not confirmed: 1.4% |
| | 4.2 ms away | 78-79 to 69-70 | 104-163 to 93-151 | not confirmed |

The first base round of the search read a cold disk (p99 23 s) and is left out. `cost-by-project` would not have been kept on this result: its median is 12% lower, its p99 gain is not proven, and nothing is slower.

`gateway/usage` and `gateway/sources` share the same change. Their medians fell (84 to 48 ms, 20 to 16 ms); their p99 gains were inside the noise, so they are not claimed.

- **Pricing** (`shared/llm-value.ts`). The per-model price expression ran up to three times per request row, in `numeric`. It now runs once, for priced rows only, in whole nano-dollars. Predicted: about half the database time. Compared on all 250,000 rows, per row and per group: 0 differences. A total that adds per-session floats (`gateway/sources`) can still move in its last digit with row order, as before.
- **Documents** (`shared/encoded-document.ts`). Bodies that are the same for every caller are serialized and compressed once per catalog revision. Predicted: under 20 ms. Costs one string and up to two encodings per live catalog.
- **Cost summary** (`shared/cost-rollups.ts`). Requests collapse per session, model and day before six grouping sets count distinct sessions.

**Config release** (`config-releases/base-tip.ts`). Every running box asks once a minute, and each ask took a project lock and a row lock in a six-statement transaction, which also wrote to the WAL. A base tip proven inside the interval is now one read; everything else still goes through the lock. 19 to 15 statements per ask. Base `c28292f4`, 40 sessions of 4 workspaces. p50 / p95 / p99 in ms:

| Rate | Requests a round | Base | Candidate | p99 gain |
|---|---:|---|---|---:|
| 30/s | 1,800 | 12.6/19.3/32.7, 11.5/21.9/32.7 | 10.3/19.4/29.5, 9.4/14.9/26.4 | 10% |
| 60/s | 3,600 | 11.5/22.1/36.0, 11.4/23.5/35.1 | 10.0/19.3/29.9, 9.5/19.8/31.2 | 11% |

A first run at 60/s is discarded: the disk of the test computer stopped the database for 13 s in one base round.

**Session search** (`projects/lib/session-list.ts`). Each session's stored record is read once instead of once per searched field. Base `8ca515cf`, 24,000 sessions with records of 8 to 60 KB, 241 requests a round at 1/s, query compilation (`jit`) off in both. p50 / p95 / p99 in ms:

| Search | Base | Candidate | p99 gain |
|---|---|---|---:|
| sidebar (`parent=root`), little or no match | 1227/1299/1563, 1221/1274/1292 | 582/597/609, 590/702/845 | 35% |
| every session, no match | 1175/1363/2098, 1186/1246/1292 | 567/589/623, 567/585/664 | not claimed, base noise 805 |
| plain list, 10/s, control | 38/47/59, 38/50/56 | 38/47/56, 39/47/57 | no change |

It still visits every session. With the records on a cold disk the first search took over 25 s on both. A stored, indexed search text would end that; it needs a migration.

- **Session costs** (`shared/session-costs.ts`). The page is picked by spend, then its rows get their full figures. Predicted: under 90 ms p50. A first version that read compute spend per shown session was three times slower.
- **Cost by project** (`shared/cost-rollups.ts`). Rows collapse per session before they are grouped by project.

**All endpoints together**, 60/s for 180 s, 10,800 requests a round, before the last two changes: p50 8.9/9.1 to 8.7/8.2 ms, p95 77/77 to 46/43 ms, p99 192/195 to 85/80 ms. No errors, no dropped arrivals.

**One at a time**, 265 endpoints at 80 requests a round: p99 is then the second slowest request, and two rounds understate its noise. 16 endpoints looked slower; with 1,200 requests a round, none did. Use at least 1,200 for a p99 verdict on a fast endpoint.

**One change request** (`projects/routes/change-requests.ts`). The Git credential is read only for an open request, the read filter only for a closed one: the filter tests every open suggestion of the workspace. A member's read of a merged request runs 5 statements, not 12. Base `c28292f4`, 24 open suggestions, 1,200 requests a round at 20/s. p50 / p95 / p99 in ms:

| Request | Base | Candidate | p99 gain |
|---|---|---|---:|
| merged | 15.1/24.7/36.0, 15.4/30.8/40.6 | 8.9/16.9/27.3, 9.0/14.8/28.6 | 21% |
| closed | 17.3/30.5/39.5, 21.0/37.5/55.0 | 14.3/23.3/34.8, 14.0/23.9/32.9 | not claimed, base noise 15 |
| open | 29.7/47.1/58.2, 29.3/50.5/73.2 | 26.0/42.2/51.7, 29.8/47.6/62.4 | no change |

Predicted from the code: about 89 statements before. Measured: 12. Git itself is not in these numbers, the fixture has no upstream.

**Drive listing in a session** (`drives/service.ts` `planSessionDrives`). A session that is not its person's own private one plans its folders on every Drive request. The plan read the project row three times, and its route read the drive, the session, the grants and the private folders a second time. Each is now read once and passed on: 33 to 25 statements. Base `6b839516`, 60 agent folders, 40 channels, 6 sessions, 1,220 requests a round at 20/s, 4 alternating rounds a version on the same cores. Range of the rounds in ms:

| Database | | Base | Candidate | p99 gain |
|---|---|---|---|---:|
| 4.2 ms away, as in prod | p50 | 265 to 276 | 166 to 169 | |
| | p99 | 329 to 389 | 193 to 202 | 38% |
| same machine | p50 | 17.9 to 19.0 | 15.6 to 17.4 | |
| | p99 | 38.3 to 40.6 | 35.3 to 38.3 | not claimed |

A person's own session does not use the plan here: no change in either test.

**Drive listing in a person's own session** (`drives/service.ts` `driveSubjectFor`). The request passes on the project row and the session it read already, and works out the session's agent folder next to the other access reads, not after them. 29 to 25 statements. Base `520914fd`, same setup:

| Database | | Base | Candidate | p99 gain |
|---|---|---|---|---:|
| 4.2 ms away | p50 | 251 to 262 | 182 to 183 | |
| | p99 | 290 to 308 | 207 to 212 | 27% |
| same machine | p50 | 21.1 to 22.9 | 18.0 to 20.6 | |
| | p99 | 40.5 to 50.7 | 36.4 to 44.3 | not claimed |

**Correction: one change request, and config release.** Their tables above come from runs with each version on different cores. Repeated on the same cores, `6b839516` against `398c6320`, 1,220 requests a round, 4 alternating rounds a version:

| | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| merged request | same machine | 11.0-11.5 to 7.3-8.1 | 27.3-28.9 to 22.9-24.9 | 9%, not 21% |
| | 4.2 ms away | 109-114 to 48-50 | 128-133 to 63-69 | 46% |
| open request | same machine | 26.8-29.1 to 24.2-25.9 | 53.8-55.8 to 46.0-48.9 | 9% |
| | 4.2 ms away | 143-152 to 107-114 | 175-195 to 135-151 | 14% |
| config release | same machine | 13.3-15.2 to 10.9-11.9 | 35.4-39.3 to 28.7-31.6 | not claimed, inside the noise |
| | 4.2 ms away | 112-114 to 77-79 | 136-150 to 98-104 | 23% |

**Session log, read again** (`projects/session-log-read.ts`). In 24 h of prod, one CLI read one log 42,294 times of 60,843 reads of all logs, and 20 sessions made 94% of them. A page made before is now checked against its rows and sent again, compressed once. The check compares the transaction that wrote each row (`xmin`) of the log, its threads and the window: it catches every write, and opens no payload (0.13 ms). The first read of a page runs the same single statement. Up to 64 MiB a process. Base `05f03cb5`, gzip, 4 alternating rounds a version on the same cores, ranges of the rounds in ms:

| Reads | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| again, 5 logs, 2 MiB pages, 10/s | 4.2 ms away | 147-158 to 70-73 | 168-199 to 83-95 | 44% |
| | same machine | 88-91 to 12-13 | 114-125 to 27-33 | 71% |
| again, 10 logs, 2 MiB pages, 10/s | same machine | 91-92 to 90-92 | 124-126 to 117-128 | no change |
| first, 0.7 MB and 2 MiB pages, 10/s | same machine | 56-58 to 54-57 | 108-110 to 104-109 | no change |

The first two rows and the third are of the merged version `8c36d91`. It reserves room for a page in both encodings, so about 7 pages of 2 MiB fit in a process: 10 logs read in turn push each other out. In prod 3 logs made 88% of the reads.

A first form kept the page but not its compressed copy. At 0.7 MB it gave 16% at p99 on the same machine, and no verdict 4.2 ms away.

**The gate for signed-in reads** (`src/__tests__/integration-read-gate.test.ts`). For 36 of the busiest reads and the three cost reads: the answer for the owner, a stranger, no credential and a wrong one, the fields the answer must have, and the statements it may run, also with four times the rows. All 34 resource-relative reads reject an absent id; `/me`, `/notifications` and the cost reads describe the caller and have no resource id. The 14 child-resource reads also reject an absent child inside an accessible workspace. It runs in the database lanes: nightly on `dev`, in the release suite, and on a pull request with the `test` label. Statements, not milliseconds: they are the same on every machine. On `6b839516`, before the changes above, it fails on both change request reads and both Drive reads. The review inbox has no budget: it starts background work that its count includes.

**Artifact page and list** (`artifacts/service.ts`, `projects/lib/artifact-access.ts`). The page read, one after another: the caller's access, the artifact row, its publisher's grants, its publisher's groups, the people, then its files in storage. The row is now read next to the access and used only after it, grants and groups at once, and people and files at once. A one-file artifact asks storage for its file once, not twice; the drive row is read once. 21 to 19 statements. Prod, 24 h to 2026-12-22: 16,700 pages, p50 213 ms. Base `60fe1760`, storage answers in 50 ms, half folders and half single files, 3 people, 20/s, 4 alternating rounds a version on the same cores, ranges in ms:

| Read | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| page | 4.2 ms away | 239-242 to 189-195 | 309-319 to 247-264 | 15% |
| | same machine | 114-115 to 112 | 135-141 to 131-136 | not claimed |
| list | 4.2 ms away | 127-129 to 108-112 | 183-192 to 158-167 | 9% |

The list gains because it asks the same publisher check. Predicted for the page: p50 at least 10% lower; measured 20%.

**Diff of a merged change request** (`projects/git/merge.ts`, `mirror.ts` `mirrorHoldingRange`). The commands that make the diff take 14 ms; every view first fetched from the Git host, or waited behind another reader's fetch. A merged request's diff is between two recorded commits, which never change, so it now skips the fetch when the store holds both and their merge base. When it does not, it fetches as before. An open request still asks for its branch tips each time. Base `851fcca0d4`, Git host stand-in that waits 400 ms, 13 merged and 14 open requests, 20/s, 4 alternating rounds a version on the same cores, 1,220 requests a round, no errors, ranges in ms:

| Request | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| merged | 4.2 ms away | 424-441 to 86-89 | 688-734 to 121-124 | 82% |
| | same machine | 351-385 to 25-29 | 604-666 to 47-55 | 91% |
| open (unchanged path) | 4.2 ms away | 425-455 to 426-434 | 693-742 to 697-709 | none, as predicted |

The size of the gain is the wait for the Git host, 400 ms here. The first view of a request still downloads its file content. Predicted: a merged request's p50 falls by the whole fetch.

**Needs-input, asks, session drives** (`routes/approvals.ts`, `lib/session-asks.ts`, `routes/session-drives.ts`, `drives/service.ts`). Prod, 24 h: 16,746, 17,738 and 10,308 reads, p50 59, 50 and 61 ms, nearly all of it waiting for the database.
- `needs-input` read four stores and the caller's role one after another, then the sessions, then the private channels. Now two steps. Still 9 statements.
- `asks` walked up from each waiting connector call's session to its root, one row at a time. It now uses the one-read walk that Needs you already had: 26 to 16 statements with 11 such sessions, and the same number for any count.
- Session drives read the sandbox row twice, and the project row again for a flag. 12 to 10 statements, and the personal check runs next to the mounts.

Base `851fcca0d4`, 20/s, 4 alternating rounds a version on the same cores, 1,220 requests a round, no errors, ranges in ms:

| Read | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| `needs-input` | 4.2 ms away | 91-93 to 64-65 | 116-118 to 87-90 | 23% |
| `asks` | 4.2 ms away | 218-223 to 85-86 | 258-273 to 112-116 | 55% |
| session drives | 4.2 ms away | 94-96 to 68-69 | 109-120 to 85-88 | 19% |
| all three | same machine | 12-23 to 12-18 | 29-42 to 28-39 | not claimed |

On one machine `needs-input` p99 went from 32.4-32.9 to 32.6-35.8: the rounds overlap, no verdict. The gain on `asks` depends on how many connector calls wait: with none, nothing changes.

**Connectors list, peer messages** (`connectors/db-deps-catalog.ts`, `lib/session-connector-bindings.ts`, `peer-messages/service.ts`). Prod, 24 h: 26,147 and 17,213 reads, p50 93 and 48 ms.
- The connectors list read its rows after the check for the caller's own computers, then five batches in a row inside the account lookup, the ownership and the icons. The rows are now read next to the computer check, and again when that check wrote something. Only the audience still waits, for whether the caller is a service account. Still 18 statements.
- Peer messages marked expired messages first, then listed. Both now start at once; the list is read again when a message expired.

Base `066d917558`, 20/s, 27 connectors with 769 tools, lists of 15 to 100 messages, 4 alternating rounds a version on the same cores, 1,220 requests a round, no errors, ranges in ms:

| Read | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| connectors list | 4.2 ms away | 129-132 to 89-90 | 160-167 to 113-124 | 22% |
| peer messages | 4.2 ms away | 69-70 to 60-62 | 91-94 to 77-83 | 8% |
| both | same machine | 11-18 to 11-15 | 29-38 to 28-37 | not claimed |

Not changed: 104 of 27,158 connector lists took over a second in prod in 24 h. 31 of them ran Git commands, once per workspace, which fits the first list making the built-in connector. The other 73 are not explained.

**Looked at, not changed: triggers and review summary.** Triggers (1,010 reads a day, p50 238 ms) waits for a Git fetch that keeps the list true to the manifest. Review summary already makes its counts at once.

**The project row of every workspace GET** (`middleware/workspace-account.ts`, `workspaces/rows.ts`). A GET under `/v1/workspaces/:id/` read the token, the workspace record, the caller's roles and the project row, one after another. The gate now starts the project row read next to its own reads. The row still decides nothing until `loadProjectForUser` judges it, the first load of a request takes it once, and a refused request drops it. The statement count is the same. Prod, 24 h: 372,234 successful workspace reads, p50 73 ms. Base `749e31a826`, 20/s, 4 alternating rounds a version on the same cores, no errors, ranges in ms:

| Read | Database | Round | p50 | p99 | Verdict |
|---|---|---|---|---|---|
| session turn | 4.2 ms away | 180 s | 78-80 to 69-71 | 97-102 to 89-91 | 5.7%, spread 5.3 ms |
| 12 busy reads, mixed | 4.2 ms away | 180 s | 71-72 to 62-64 | 97-100 to 89-94 | not claimed: 2.6% |
| session turn | 4.2 ms away | 61 s | 81-84 to 71-72 | 102-112 to 90-98 | not claimed |
| 12 busy reads, mixed | 4.2 ms away | 61 s | 72-73 to 63-65 | 100-104 to 91-100 | not claimed |
| `needs-input` | 4.2 ms away | 61 s | 64-68 to 56-60 | 83-98 to 74-92 | not claimed |
| the mix and `needs-input` | same machine | 61 s | 13-15 to 12-13 | 30-37 to 25-34 | not claimed |

The 61 s rounds proved no p99 gain. One repeat with 180 s rounds was fixed in advance as the last one. The p99 win is small; the median is 11 to 13% lower in every run with the database away. Predicted: 4 to 5 ms; measured 8 to 11 at the median.

Not changed: the gate's workspace read also compares the stored record with a computed one (about 5 ms of database time here). It belongs to the workspaces move.

**Session log, one session with 318 threads** (`apps/cli/src/commands/sessions-chat.ts`). In 24 h of prod, 42,612 of 95,204 reads were one CLI on one log: about 318 requests at once, about every 10 minutes, p50 351 ms on 0.18.27 against about 90 ms for all other logs. `kortix sessions log` asked for every thread of the session, one request each, and the text view printed only the root thread. It now asks for the root thread alone; `--json` prints every thread and still asks for each. Local, 319 threads, 4 runs: 319 requests and 30 MB to 1 request and 0.3 MB, 1.9-2.5 s to 0.25-0.28 s, same output. One such page costs the server the same as a page of a 2-thread session (16-19 ms against 13-18), so the route itself is unchanged. Whether that prod client reads text or `--json` is not known.

**Needs-you and the Agents list with open folder requests** (`lib/http-grant-decider.ts`, `needs-you/stores.ts`, `drives/routes.ts`). For each open request for a folder, both lists ran `GET /v1/drives/:id/access` inside the process, with its own sign-in and the person's whole Drive access, after their other reads. Prod, from 2026-12-24 21:48 UTC: 3 such reads a list, 100 to 125 statements in the slow ones, needs-you p50 782 ms with them against about 90 without in the same period. Now one folder is asked once a request, the reads of one drive share the lookup, and the ask runs next to the other reads. One more folder adds 1 statement, not 21. Base `535cc55112`, 3 open requests (93 statements, 4 sign-ins on the old code), 5/s, 4 alternating rounds of 180 s, no errors, ranges in ms:

| Read | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| `needs-you` | 4.2 ms away | 336-340 to 300-303 | 380-400 to 336-342 | 10% |
| | same machine | 58-59 to 43-45 | 80-96 to 68-73 | not claimed |
| `bots` | 4.2 ms away | 120-123 to 121-122 | 369-376 to 343-353 | not claimed |
| | same machine | 19-20 to 19-21 | 70-80 to 57-63 | not claimed |

A first run with 90 s rounds had no verdict on `needs-you` (7.0%, inside the spread); one repeat with longer rounds was fixed in advance. What is left is the Drive lookup itself, about 200 ms here with the database away.

**Not kept by the p99 rule: one fetch less in a config release check** (`config-releases/base-tip.ts`, `projects/git/mirror.ts`). A running box asks once a minute. When the proof of the base tip has expired, the ask fetches the branch twice: for its agent's grant, then for the release. Prod, 24 h: about 7% of 52,510 asks take over 1 s and hold half of the time; 1,290 of the timed ones on 0.18.27 ran exactly 12 Git commands with 2 refreshes. The trial let the second check use the proof the first had just shared, through the same database row and its fence against base moves. 672 of 672 answers equal, 24 of 24 sessions saw a direct push. Base `ffd35b3c1e`, Git host 400 ms, 20 workspaces with one box each, 10/s, 4 alternating rounds, no errors, ranges in ms:

| Database | Round | p50 | p99 | Base spread | Verdict |
|---|---|---|---|---:|---|
| 4.2 ms away | 120 s | 1026-1042 to 561-569 | 1400-2276 to 653-754 | 876 | none |
| same machine | 120 s | 849-854 to 431-435 | 908-1439 to 543-1932 | 530 | none |
| 4.2 ms away | 300 s | 1011-1017 to 557-561 | 1084-1610 to 598-676 | 526 | none |
| same machine | 300 s | 851-853 to 431-433 | 922-1407 to 477-670 | 485 | none |

The median halves in every round and the Git host gets half the fetches. The base's own p99 moves more between rounds than the gain, so the rule gives no win. The 300 s run was fixed in advance as the last. The patch is kept with the evidence.

**Needs a decision, not changed: billing status** (`billing/services/usage-breakdown.ts`). Prod, 24 h to 2026-12-25 01:40 UTC: one account made 692 of the reads; 122 took over 1 s and 19 ended as 503 at the 25 s limit, almost all of it database time in 7 statements. The one statement that grows with the account sums every debit of the billing period from `credit_ledger`; no index covers it, so it reads each row. That it is the slow one is read from the code, not from a prod query plan. A fix that keeps the answer exact needs a migration: a covering index, or a stored running total.

**Waits for a decision: the first view of a workspace after a quiet spell** (`projects/config-summary/service.ts`). `GET /detail` serves a saved summary while a proof under 5 minutes old names its commit. After a quiet spell the proof is older, so the page is built from Git again, even when nothing moved. Prod, 24 h: 135 of 1,101 views took over 1 s and held 391 of 489 s; the slow ones came a median of 46 minutes after the workspace's last view and most ran 60 to 157 Git commands. The trial waits for the tip check that the read already starts (at most 5 s) and asks the same gate again; a moved or unreachable upstream goes live as before.

Base `8d7b8a741b`, Git host 400 ms, 80 repositories with 8 imports and 45 skills (81 commands on the old code), 300 first views a round on a new process, 1 a second, 4 alternating rounds, no errors, ranges in ms:

| Git store | Database | p50 | p99 | Gain, base spread | Verdict |
|---|---|---|---|---|---|
| kept | 4.2 ms away | 858-885 to 620-632 | 918-1017 to 651-670 | 248, 98 | 27% |
| kept | same machine | 774-804 to 482-484 | 834-884 to 506-522 | 312, 51 | 37% |
| empty | same machine | 2481-2523 to 896-897 | 2629-2694 to 909-929 | 1700, 65 | 65% |
| empty | 4.2 ms away | 2675-2743 to 1070-1072 | 2849-13590 to 1093-1113 | 1736, 10741 | none: one base round stalled |

The terms fixed before this run asked for a win in both rows with the distant database. One has none, so it was not merged on the author's own decision. Two earlier runs do not count: light repositories (5 to 25 commands) gave no verdict, and there a kept store with the distant database had a WORSE median, 575-613 to 631-642; a run at 4 a second overloaded the old code and is void.

**The lookup of a person on a Drive** (`drives/service.ts` `driveSubjectFor`, `drives/agent-drives.ts`, `drives/routes.ts`). What a person reaches in Files was read one step after another: which agents they may use (the longest chain), then their folder grants, their own folder, the agents' accounts, private channels, project rights and list rows. Each read now starts at once and waits only for the one it needs. With `path_access` on, the agent manifest is read once, not twice: 22 to 19 statements. Base `09adf088d9`, 5/s, 4 alternating rounds of 90 s, no errors, ranges in ms:

| Read | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| `drives/:id/access` | 4.2 ms away | 179-182 to 114-115 | 197-214 to 133-138 | 30% |
| | same machine | 24-25 to 16-17 | 47-52 to 33-39 | 15% |
| `drives` list | 4.2 ms away | 216-219 to 150-151 | 241-243 to 169-175 | 28% |
| | same machine | 28-31 to 22-24 | 50-55 to 39-44 | not claimed |
| `needs-you`, 3 open folder requests | 4.2 ms away | 300-303 to 201-204 | 333-349 to 226-242 | 27% |
| | same machine | 45-53 to 39-42 | 65-88 to 63-68 | not claimed |

**Looked at, not changed: sandbox health.** 118 of 4,781 polls in 24 h took over 1 s: about two a workspace, the first poll a server process gets. It feeds an alert in the background and serves its last answer after that.

**The rules of an agent's request** (`connectors/project-policies.ts` `loadGateRules`, `middleware/agent-operation-gate.ts`). Every request of an agent session outside the internal routes is decided by the workspace's rules, the rules of the `kortix` connector and the agent's rule set on it. The gate read these, the connector and the project's metadata in about four steps: in prod the sign-in stage of a slow agent request took 33 to 35 ms at the median, a person's 6 to 8. It is now one statement, two when the agent has a rule set: 4 fewer a request. Base `8a27d1b7cb`, 20/s, 3 agent sessions, 4 alternating rounds of 90 s, no errors, ranges in ms:

| Read | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| session detail | 4.2 ms away | 104-105 to 87-88 | 124-131 to 108-112 | 9% |
| 6 agent reads, mixed | 4.2 ms away | 94-95 to 77-78 | 121-124 to 100-105 | 14% |
| both | same machine | 13-14 to 13-14 | 29-36 to 29-34 | not claimed |

**A ChatGPT login that does not run the model** (`packages/llm-gateway/src/pipeline`). OpenAI refuses a model for the whole account when its plan does not include it. The API ranks such a login last for 15 minutes, but a login that is the only one was still asked first on every model call: the refusal (about 0.3 s in prod), a report and one more lookup, before the project's fallback started. The gateway now keeps the refusal per login for 10 minutes and starts at the first fallback. It is keyed on a hash of the credential, so a reconnected, added or removed login is asked at once; with no fallback, or when the fallback fails, nothing changes for the caller. Base `00e67eae39`, stand-ins with prod's median times and an assumed 1 s to the fallback's answer, 60 logins that change every 180 calls, 20/s, 4 alternating rounds of 90 s, no errors, ranges in ms:

| Model call | p50 | p95 | p99 | p99 gain |
|---|---|---|---|---:|
| login refused, fallback answers | 1413-1419 to 1083-1091 | 1506-1512 to 1176-1180 | 1526-1530 to 1186-1423 | 7% |
| healthy login | 101-102 to 101-102 | 106-111 to 106-110 | 107-119 to 109-115 | none |

In three of the four rounds p99 fell 22%. In the fourth 2% of the calls asked a login again, as after a hold ends, so its p99 is one of those calls. With real models the saving is the same 0.3 s of a longer call.

**The same with a second ChatGPT login.** When another login serves the model, the refused one can still come first in the list the API sends, on every call: seen in prod after another login had joined. The API means to rank it last for 15 minutes; why it did not is not proven. The gateway now leaves a login out for 10 minutes after its refusal while another one can serve. It is left out, not put last: after the other login's usage limit, a late refusal would hide that limit and end a chain that retries only transient failures. Base `e026e0128e`, same stand-ins, 1 s to the serving login's answer assumed, 20/s, 4 alternating rounds of 90 s, no errors, ranges in ms:

| Model call | p50 | p95 | p99 | p99 gain |
|---|---|---|---|---:|
| first login refuses, second answers | 1349-1353 to 1050-1053 | 1442-1450 to 1140-1145 | 1458-1469 to 1152-1342 | 8% |
| one healthy login | 101-102 to 101-102 | 106-109 to 107-111 | 109-118 to 111-116 | none |

**The frames a session's computer sends** (`projects/routes/turn-stream.ts`). Every frame (the runtime's pin, a turn's begin and end, the boot claim) read the box, the box again and then its session, one after another. It is now one read: 2 statements fewer on every kind, `runtime_session` 7 to 5 in the test. Base `b831237c5a`, one sequence of three frames, 5 a second, 40 sessions, 4 alternating rounds of 240 s, ranges in ms:

| Frame | Database | p50 | p99 | p99 gain |
|---|---|---|---|---:|
| `runtime_session` | 4.2 ms away | 57-59 to 41 | 118-124 to 101-105 | 11% |
| `turn_begin` | 4.2 ms away | 132-136 to 114-118 | 175-181 to 157-166 | 5.0% |
| `end` | 4.2 ms away | 151-155 to 134-137 | 194-200 to 174-177 | 8% |
| all three | same machine | 9-19 to 8-20 | 26-37 to 22-40 | none |

`turn_begin` is at the 5% line: 8.83 ms gained, 8.75 needed. An earlier run at 10 sequences a second overloaded the old code and is void. From the sixth distant round on, the test server's own idle sweep had parked one of the 40 boxes, so its frames were refused at sign-in on both versions (at most 90 of 3,600 a round). The test database did not wait for its disk on commit; both versions write the same rows.

**The agent names of Needs you** (`lib/needs-you/roster.ts`, `git/mirror.ts` `withStaleMirrorReads`). In prod one person's polls, 15.5 s apart, took either about 80 or about 560 ms: every third or fourth one found the Git mirror past its 60 s refresh interval and waited for a fetch, only to name the agents in the list. That read now follows the rule of page views: the warm mirror answers and is refreshed behind the response, at most 5 minutes old for a push that bypassed Kortix, and never after a move Kortix made. It covers this read alone: a read of the same request that decides access still fetches. The Review list names agents through the same function. Base `4c6963fc6c`, Git host 400 ms, 23 workspaces polled every 1.5 s against a 6 s interval, 4 alternating rounds of 120 s, no errors, ranges in ms:

| Database | p50 | p95 | p99 | p99 gain |
|---|---|---|---|---:|
| 4.2 ms away | 94-99 to 93-96 | 560-609 to 133-178 | 600-686 to 157-323 | 46% |
| same machine | 20 to 19-20 | 447-452 to 28-43 | 464-474 to 38-4899 | none: one round stalled |

In the stalled round the whole test computer stood still for 5.9 s: eight separate git processes froze and ended with the server at the same moment. The other three rounds have a p99 of 38 to 42 ms.

**Looked at, not changed: calls of connected apps** (98,402 a day in prod, p50 967 ms). About 85% of a call is the provider. Kortix adds about 190 ms: 20 statements, already combined in earlier work. Most calls make two requests to the provider: the first checks that the connected account is still the expected one. That check is never remembered, on purpose.

**Two rules for the next measurement.** Run both versions on the same cores: on different ones an unchanged control moved by up to 56% at p99. And put the database a few milliseconds away: on one machine a statement costs almost nothing, in prod about 5 ms, so a change that saves round trips shows only there.

**Correction: how far away the database was.** "4.2 ms away" in the tables above is one round trip. A statement with a parameter takes two (`DB_PREPARE_STATEMENTS` is off by default, `packages/db/src/client.ts`), so it cost 8.6 ms there and costs about 5 to 6 ms in prod. The milliseconds saved by running fewer statements are therefore overstated about 1.6 times; the percentages less. The verdicts were not measured again: one at the 5% line, such as `turn_begin`, may not hold at prod's distance. Later runs use 1.2 ms each way: 5.3 ms a statement.

**Looked at, not changed: bots list.** 19 to 22 statements, 39 to 48 when it renews the per-Bot counts it keeps for 15 s. Every read is already one query for all Bots.

**Rejected: session list.** Passing on the project row's flags and reading the models next to the working state saves 2 of 27 statements and three waits. With the database 4.2 ms away the median went from 176-196 to 151-174 ms, but p99 had no verdict in 4 and then in 8 rounds a version: 207-340 to 205-256. Session detail already reads in parallel up to the pool size: nothing safe to gain.

**Rejected, reverted.** One metadata read per sandbox-template list and one grant read per secret-resource list instead of one per row (the lists issue 16 and 26 queries at 8 templates and 20 secrets): no p99 gain at those sizes.

**Contract.** 6,794 paired requests over every GET and HEAD route, legacy aliases included: owner, second tenant, anonymous, bad credential, unknown id, bad query, gzip. The only differences were fields on which the base revision also differs from itself (clocks, ids it creates on first read). Streams are not covered.

**Needs a decision, not changed.** A daily rollup for the spend reads (migration), and an ETag on `llm-catalog` (new response header, lets clients skip the transfer).

# Round 1: public documents

These are local results for four fixed, public documents and probes, **not** a production latency claim. Base `7d101bf0`, Linux, Bun 1.4.4, Hono 4.13.18 and k6 2.4.0. Production-mode entry and dispatcher, no database, schema boot, providers or workers. The session prompt benchmark creates and starts sessions and submits prompts, so it is deliberately not used to load-test these GETs.

## Reproduce

Install the frozen API workspace and k6. Run `bash apps/api/scripts/perf/run.sh /absolute/path/to/new-directory` in each checkout with the same harness. Run `node apps/api/scripts/perf/compare.mjs /path/to/base /path/to/head`. It fails when an answer changed, or when both rounds of a route take more than twice the slower base median; p95 and p99 are for the reader. (Until 2026-12-26 it judged p99, and failed identical code compared with itself.) It also runs every night, dev against prod. Use one quiet machine and no concurrent builds. Here the server was pinned to cores 0–1 and the client to 2–5. The CI job runs both revisions sequentially on one runner when the `test` label is added to a dev PR. It also supports manual dispatch. No remote host or user-supplied route is accepted. `spec` = `/v1/openapi.json`, `docs` = `/v1/docs`, `live` = `/health/live`, `v1live` = `/v1/health/live`.

Each revision runs two rounds: 30 s at 12 requests/s for the spec, 60/s each for the other three, then all four at once. These paths contain no resource IDs. Vary negotiation, caller headers, query strings, origin and client. The two fake bearer headers exercise private cache policy, **not** authenticated tenant access. The 32 before-change cases include anonymous, malformed, credential-bearing, revalidation and compressed variants. Each run records its revision's status, stable headers, wire digest and decoded digest once, then holds later responses to them, also under load. `compare.mjs` fails unless the candidate's record equals the base's. Request IDs, trace IDs, timing and transport dates are not stable. The OpenAPI document may differ in its own bytes when a change edits the API; everything else about it may not.

## Results

Times are p50 / p95 / p99 in milliseconds. Errors and dropped iterations: zero in both revisions. Noise is the absolute gap between baseline p99s, per workload. A win requires the slower candidate run to beat the faster baseline by more than **both** 5% and that gap. CI fails for a repeatable regression (both candidate p99s exceed the faster baseline by more than that gap), errors, drops, incomplete loads or a changed contract. A noisy control is not a win. Mixed subrows break down the same requests, not additional load.

| Workload | Base 1 | Base 2 | Trial 1 | Trial 2 | Noise | Requests | p99 |
|---|---|---|---|---|---:|---:|---|
| spec | 41.96 / 45.88 / 54.59 | 42.07 / 45.40 / 50.14 | 1.33 / 6.12 / 12.65 | 0.95 / 5.60 / 15.34 | 4.45 | 720 → 722 | win |
| docs | 0.72 / 1.13 / 13.03 | 0.72 / 1.12 / 12.52 | 0.76 / 1.14 / 6.61 | 0.61 / 0.85 / 1.26 | 0.51 | 3602 → 3601 | win |
| live | 0.50 / 0.71 / 11.06 | 0.58 / 0.78 / 10.68 | 0.47 / 0.69 / 8.27 | 0.46 / 0.72 / 14.85 | 0.39 | 3602 → 3602 | inconclusive |
| v1live | 0.56 / 0.84 / 8.89 | 0.56 / 0.80 / 12.76 | 0.50 / 0.72 / 6.00 | 0.45 / 0.73 / 14.86 | 3.87 | 3602 → 3602 | inconclusive |
| mixed | 0.68 / 26.42 / 43.78 | 0.54 / 24.98 / 43.51 | 0.71 / 3.35 / 14.03 | 0.72 / 2.94 / 9.37 | 0.26 | 11526 → 11524 | win |
| mixed:spec | 42.33 / 50.06 / 61.21 | 42.27 / 45.34 / 50.17 | 1.11 / 6.18 / 12.09 | 1.15 / 5.97 / 10.10 | 11.03 | 720 → 722 | win |
| mixed:docs | 0.70 / 5.47 / 16.31 | 0.58 / 5.47 / 8.96 | 0.73 / 1.55 / 14.63 | 0.75 / 1.47 / 9.62 | 7.35 | 3602 → 3601 | inconclusive |
| mixed:live | 0.65 / 5.33 / 16.68 | 0.51 / 3.04 / 8.97 | 0.66 / 1.48 / 14.04 | 0.64 / 1.57 / 9.30 | 7.70 | 3602 → 3600 | inconclusive |
| mixed:v1live | 0.51 / 5.85 / 16.64 | 0.52 / 3.31 / 8.32 | 0.66 / 1.55 / 13.88 | 0.65 / 1.46 / 9.18 | 8.33 | 3602 → 3601 | inconclusive |

## Why this changed

The existing immutable spec was already serialized once, but the CPU compressed it again for every eligible request. Identity was 4,278,972 bytes in 4.20 ms; gzip was 382,944 bytes in 43.60 ms. In the first baseline k6 trial median receive time was 38.05 ms, versus 0.16 ms after; receive p99 fell from 40.51 to 2.36 ms. First-byte p99 was 16.39 vs 12.07 ms. These are separate distributions, not additive. There are no database or upstream calls on this path.

Prediction before change: warm spec p99 below 15 ms, mixed below 20 ms. Reuse two encodings per frozen document, about 766 KB total at this revision. No user metadata, HTTP response or shared service is cached. The first client reads the streaming output while a copy populates the representation. A failed fill is evicted. Development formatting, HEAD, no encoding and 304 stay on the original paths.

Rejected: a direct Blob stream altered chunked framing to Content-Length. Buffering the first read delayed its first byte; one run coincided with a typecheck (61.93 ms spec p99) and the live control regressed in both rounds. Neither trial is the implementation measured above. The final candidate streams the first read, keeps the original framing and ran without compiler contention. Both live controls exceeded their baselines in the second round only. Do not infer a live-route speedup. The docs-only handler was unchanged; its lower p99 is not attributable to the spec fix.

## Not changed

Ranked hypotheses, not approved changes: an anonymous edge hit could avoid an origin round trip and previously about 40 ms of compression. Build-time generation might avoid the first spec construction (one cold sample ~547 ms), not steady-state work. Shared tenant caching, precomputed DB tables, background jobs, replicas and API/DB colocation have no demonstrated benefit here (zero DB calls). Regional placement can only save the affected network legs. HTTP/2 or HTTP/3 and TLS 1.3 resumption could save a cold handshake, not this reused loopback connection. No upstream waits or dropped iterations justify hedging, shedding, retries, runtime or capacity changes. No migrations, timeout changes or production load. For large resource APIs, evaluate optional field selection, explicit expansion or batching, smaller opt-in pages and streaming with clients separately: they would change the contract.

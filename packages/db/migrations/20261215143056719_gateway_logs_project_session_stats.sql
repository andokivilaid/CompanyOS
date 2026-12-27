-- Migration: gateway_logs_project_session_stats
--
-- Tell the planner that a session_id belongs to one project_id.
--
-- The trigger-run list sums each run's LLM spend with a correlated subquery
-- (`triggerRunCostsQuery`, apps/api/src/projects/trigger-runs.ts):
--   WHERE project_id = <run's project> AND session_id = <run's session>
--     AND created_at BETWEEN <run start> AND <run end>
-- Inside the subquery both values are parameters, so Postgres treats them as
-- independent and multiplies 1/595 (project_id) by 1/13,896 (session_id):
-- about 1 row. It then picks idx_gateway_logs_session (project_id, session_id),
-- which has no created_at, and reads every row of the session from the heap.
-- On prod (2026-12-15) one page of 100 runs read 752,936 buffers in 4.07 s; a
-- browser App paging 19 loops in parallel held all 18 API pool connections
-- and slowed every API request for 10 minutes.
--
-- A dependencies statistic records project_id <- session_id. With it the
-- planner uses idx_gateway_logs_project_session_time (an index-only range
-- scan of the run's window). Locally, 100 runs over sessions of 4,200 rows
-- went from 42.8 ms to 1.79 ms.
--
-- CREATE STATISTICS and ANALYZE take SHARE UPDATE EXCLUSIVE: reads and the
-- gateway's inserts continue. ANALYZE samples 30,000 rows: 9.1 s on prod
-- (2026-12-15), hence 60 s. Without the ANALYZE the statistic stays empty
-- until the next autoanalyze, days away on this insert-only table.
set lock_timeout = '2s';
set statement_timeout = '60s';

create statistics if not exists kortix.gateway_request_logs_project_session_dep (dependencies)
  on project_id, session_id from kortix.gateway_request_logs;

analyze kortix.gateway_request_logs;

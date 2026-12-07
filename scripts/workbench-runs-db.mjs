// PostgreSQL 运行台账：保存执行时快照并为报告页提供与密钥无关的结果视图。
import { getPool, withWorkbenchTransaction, writeCase } from './workbench-db.mjs';

const runFields = `r.id, r.name, r.environment_id, r.environment_name, r.status,
  r.failure_reason, r.has_report, r.retry_of, r.created_at, r.started_at, r.finished_at,
  (EXTRACT(EPOCH FROM (r.finished_at - r.started_at)) * 1000)::int AS duration_ms`;

/** 提交运行快照；保存并运行时，草稿、运行与逐用例快照一起提交。 */
export async function createRun(ownerId, { name, environment, cases, retryOf = null, draft, caseVersion }) {
  return withWorkbenchTransaction(async (client) => {
    const savedCase = draft ? await writeCase(client, ownerId, draft, caseVersion) : null;
    const snapshots = savedCase ? [savedCase] : cases;
    const { rows: [run] } = await client.query(
      `INSERT INTO workbench_runs (owner_id, name, environment_id, environment_name, environment_snapshot, status, retry_of)
       VALUES ($1, $2, $3, $4, $5, 'queued', $6) RETURNING id`,
      [ownerId, name, environment.id, environment.name, environment, retryOf],
    );
    await client.query(
      `INSERT INTO workbench_run_cases (run_id, position, case_id, name, case_snapshot)
       SELECT $1, ordinality - 1, item->>'id', item->>'name', item
       FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS items(item, ordinality)`,
      [run.id, JSON.stringify(snapshots)],
    );
    return { id: run.id, savedCase, snapshots };
  });
}

/** 按运行时环境与用例标识筛选，匹配用例后仍展示整次运行。 */
export async function listRuns(ownerId, { environmentId, caseId, page }) {
  const where = `WHERE r.owner_id = $1 AND ($2::uuid IS NULL OR r.environment_id = $2)
    AND ($3::text IS NULL OR EXISTS (
      SELECT 1 FROM workbench_run_cases c WHERE c.run_id = r.id AND c.case_id = $3
    ))`;
  const { rows } = await getPool().query(
    `SELECT ${runFields} FROM workbench_runs r ${where}
     ORDER BY r.created_at DESC, r.id DESC LIMIT 21 OFFSET $4`,
    [ownerId, environmentId, caseId, (page - 1) * 20],
  );
  return { runs: rows.slice(0, 20), hasMore: rows.length > 20 };
}

/** 运行详情包含逐用例结果，并且只返回快照中用于展示的字段。 */
export async function getRun(ownerId, runId) {
  const { rows: [run] } = await getPool().query(
    `SELECT ${runFields}, COALESCE((
       SELECT jsonb_agg(jsonb_build_object('id', c.case_id, 'name', c.name, 'status', c.status,
         'duration_ms', c.duration_ms, 'error', c.error) ORDER BY c.position)
       FROM workbench_run_cases c WHERE c.run_id = r.id
     ), '[]') AS cases FROM workbench_runs r WHERE r.owner_id = $1 AND r.id = $2`, [ownerId, runId],
  );
  return run;
}

/** 通过率和耗时只统计最近 30 天有明确结论的运行；取消和排队不参与分母。 */
export async function getRunStats(ownerId) {
  const { rows: [stats] } = await getPool().query(
    `SELECT count(*)::int AS completed,
       count(*) FILTER (WHERE status = 'passed')::int AS passed,
       round(avg(EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000))::int AS average_ms
     FROM workbench_runs
     WHERE owner_id = $1 AND status IN ('passed', 'failed') AND finished_at >= now() - interval '30 days'`, [ownerId],
  );
  return stats;
}

/** 只允许一次领取同一个排队运行，避免重复回放。 */
export async function startRun(runId) {
  const result = await getPool().query(
    `UPDATE workbench_runs SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued'`, [runId],
  );
  return result.rowCount === 1;
}

/** 从 Playwright 步骤事件更新对应位置，用例名称相同也不会合并结果。 */
export async function recordRunCase(runId, { position, status, duration, error }) {
  await getPool().query(
    `UPDATE workbench_run_cases SET status = $3, duration_ms = $4, error = $5
      WHERE run_id = $1 AND position = $2`,
    [runId, position, status, duration ?? null, error?.slice(0, 8000) ?? null],
  );
}

/** 完成运行时一并结算未收到结束事件的用例，报告不会停留在执行中。 */
export async function finishRun(runId, status, reason = null, hasReport = false) {
  await getPool().query(
    `WITH finished AS (
       UPDATE workbench_runs SET status = $2, failure_reason = $3, has_report = $4, finished_at = now()
       WHERE id = $1 AND status IN ('queued', 'running') RETURNING id
     )
     UPDATE workbench_run_cases c SET status = CASE
       WHEN $2 = 'cancelled' THEN 'cancelled' WHEN c.status = 'running' THEN 'failed' ELSE 'skipped' END,
       error = CASE WHEN c.status = 'running' THEN $3 ELSE NULL END
     FROM finished r WHERE c.run_id = r.id AND c.status IN ('pending', 'running')`,
    [runId, status, reason, hasReport],
  );
}

/** 每个数据库命名空间和工作台用户只允许一个队列调度器。 */
export async function lockRunQueue(ownerId) {
  const client = await getPool().connect();
  try {
    const { rows: [result] } = await client.query(
      `SELECT pg_try_advisory_lock(hashtext(current_database() || ':' || current_schema()),
        hashtext($1::text)) AS locked`, [ownerId],
    );
    if (!result.locked) throw new Error('当前用户的工作台运行队列已由另一个进程启动。');
    return client;
  } catch (error) {
    client.release(true);
    throw error;
  }
}

/** 重启可以继续尚未领取的任务；已开始的任务保留异常中断记录并避免重复执行。 */
export async function recoverRunQueue(ownerId) {
  const database = getPool();
  const interrupted = await database.query(
    `SELECT id FROM workbench_runs WHERE owner_id = $1 AND status = 'running'`, [ownerId],
  );
  for (const { id } of interrupted.rows) {
    await finishRun(id, 'failed', '工作台进程中断，已停止继续运行。');
  }
  const { rows } = await database.query(
    `SELECT r.id, r.environment_snapshot AS environment,
       (SELECT jsonb_agg(c.case_snapshot ORDER BY c.position)
        FROM workbench_run_cases c WHERE c.run_id = r.id) AS cases
     FROM workbench_runs r
     WHERE r.owner_id = $1 AND r.status = 'queued' ORDER BY r.created_at, r.id`, [ownerId],
  );
  return rows;
}

/** 重跑仅选取原次运行实际失败的用例，确保用例及环境版本可追溯。 */
export async function getRetrySnapshot(ownerId, runId) {
  const {rows: [run]} = await getPool().query(
    `SELECT r.name, r.environment_snapshot AS environment,
       (SELECT jsonb_agg(c.case_snapshot ORDER BY c.position)
        FROM workbench_run_cases c WHERE c.run_id = r.id AND c.status = 'failed') AS cases
     FROM workbench_runs r WHERE r.owner_id = $1 AND r.id = $2 AND r.status IN ('failed', 'cancelled')`, [ownerId, runId],
  );
  return run;
}

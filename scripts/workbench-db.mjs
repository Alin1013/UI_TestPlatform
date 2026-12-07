// PostgreSQL 数据访问层：集中管理工作台的用户、环境、用例和工作流，避免路由直接拼接 SQL。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { decryptModelApiKey, encryptModelApiKey } from './workbench-credentials.mjs';
import { ModelGatewayError, SUPPORTED_MODEL_FAMILIES } from './workbench-models.mjs';

const { Pool } = pg;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pool;

/** 创建共享连接池；DATABASE_URL 缺失时直接报配置错误，不回退到文件存储。 */
export function getPool() {
  if (pool) return pool;
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error('缺少 DATABASE_URL，请先配置 PostgreSQL 连接串。');
  }
  pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  pool.on('error', (error) => process.stderr.write(`PostgreSQL 连接池错误：${error.message}\n`));
  return pool;
}

/** 执行幂等迁移并初始化当前工作台用户及默认运行环境。 */
export async function initializeDatabase() {
  const client = await getPool().connect();
  try {
    await client.query(await readFile(path.join(root, 'db/001_workbench.sql'), 'utf8'));
    const email = process.env.WORKBENCH_USER_EMAIL?.trim() || 'alin@example.com';
    const displayName = process.env.WORKBENCH_USER_NAME?.trim() || 'Alin Li';
    const user = await client.query(
      `INSERT INTO users (email, display_name) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = now()
       RETURNING id, email, display_name, role`,
      [email, displayName],
    );
    const baseUrl = process.env.APP_BASE_URL?.trim() || 'http://127.0.0.1:4173';
    const allowedHosts = (process.env.APP_ALLOWED_HOSTS || '').split(',').map((host) => host.trim()).filter(Boolean);
    await client.query(
      `INSERT INTO environments (name, base_url, allowed_hosts, workers, openai_base_url, midscene_model_name, midscene_model_family, is_default, created_by)
       SELECT '本地演示环境', $1, $2, $3, $4, $5, $6, true, $7
       WHERE NOT EXISTS (SELECT 1 FROM environments WHERE created_by = $7 AND is_default = true)`,
      [baseUrl, allowedHosts, parseWorkers(process.env.PLAYWRIGHT_WORKERS), process.env.OPENAI_BASE_URL || null,
        process.env.MIDSCENE_MODEL_NAME || null, process.env.MIDSCENE_MODEL_FAMILY || null, user.rows[0].id],
    );
    return user.rows[0];
  } finally {
    client.release();
  }
}

/** 将环境变量并发数转换为数据库可接受的正整数。 */
function parseWorkers(value) {
  if (!value?.trim()) return null;
  const workers = Number(value);
  return Number.isInteger(workers) && workers > 0 ? workers : null;
}

/** 获取当前用户及其环境列表，凭据只以存在标记供前端渲染。 */
export async function getBootstrap(userId) {
  const database = getPool();
  const [user, environments] = await Promise.all([
    database.query('SELECT id, email, display_name, role FROM users WHERE id = $1', [userId]),
    database.query(`SELECT id, name, base_url, allowed_hosts, workers, openai_base_url, midscene_model_name, midscene_model_family, is_default, updated_at,
                      openai_api_key_encrypted IS NOT NULL AS has_openai_api_key
                    FROM environments WHERE created_by = $1 ORDER BY is_default DESC, name`, [userId]),
  ]);
  return { user: user.rows[0], environments: environments.rows, model_families: [...SUPPORTED_MODEL_FAMILIES] };
}

/** 模型发现只复用当前用户同一网关的密钥，避免把旧凭据发送到修改后的地址。 */
export async function getEnvironmentApiKey(userId, environmentId, gateway) {
  const { rows: [environment] } = await getPool().query(
    'SELECT openai_api_key_encrypted FROM environments WHERE created_by = $1 AND id = $2 AND openai_base_url = $3',
    [userId, environmentId, gateway],
  );
  return decryptModelApiKey(environment?.openai_api_key_encrypted);
}

/** 执行时按运行所属环境取最新凭据；凭据轮换不改动历史环境快照。 */
export async function getRunApiKey(runId, gateway) {
  const { rows: [environment] } = await getPool().query(
    `SELECT e.openai_api_key_encrypted FROM workbench_runs r
       JOIN environments e ON e.id = r.environment_id AND e.created_by = r.owner_id
     WHERE r.id = $1 AND e.openai_base_url = $2`, [runId, gateway],
  );
  return decryptModelApiKey(environment?.openai_api_key_encrypted);
}

/** 保存运行环境配置；默认环境切换在同一事务中完成，保证始终最多一个默认项。 */
export async function saveEnvironment(userId, environment) {
  const encryptedKey = environment.openai_api_key ? await encryptModelApiKey(environment.openai_api_key) : null;
  const database = getPool();
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    // 按用户串行保存，防止两个并发请求同时切换默认环境。
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (environment.id && environment.openai_base_url && !encryptedKey) {
      const { rows: [saved] } = await client.query(
        `SELECT openai_base_url FROM environments
         WHERE id = $1 AND created_by = $2 AND openai_api_key_encrypted IS NOT NULL`, [environment.id, userId],
      );
      // 避免保存新网关时意外丢失可用密钥；清空整个网关配置仍可解除凭据绑定。
      if (saved && saved.openai_base_url !== environment.openai_base_url) {
        throw new ModelGatewayError('API URL 已更改，请填写新网关的 API Key。');
      }
      if (saved && !(environment.midscene_model_name && environment.midscene_model_family)) {
        throw new ModelGatewayError('请为已配置密钥选择模型及其 Midscene 模型族。');
      }
    }
    if (environment.is_default) await client.query('UPDATE environments SET is_default = false WHERE created_by = $1', [userId]);
    const result = await client.query(
      // 留空时只保留原网关的密钥，切换网关后原密钥随配置解除绑定。
      `INSERT INTO environments (id, name, base_url, allowed_hosts, workers, openai_base_url, midscene_model_name, midscene_model_family, is_default, created_by, openai_api_key_encrypted)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, base_url = EXCLUDED.base_url,
         allowed_hosts = EXCLUDED.allowed_hosts, workers = EXCLUDED.workers, openai_base_url = EXCLUDED.openai_base_url,
         openai_api_key_encrypted = COALESCE(EXCLUDED.openai_api_key_encrypted,
           CASE WHEN environments.openai_base_url = EXCLUDED.openai_base_url THEN environments.openai_api_key_encrypted END),
         midscene_model_name = EXCLUDED.midscene_model_name, midscene_model_family = EXCLUDED.midscene_model_family,
         is_default = EXCLUDED.is_default, updated_at = now()
       WHERE environments.created_by = EXCLUDED.created_by
       RETURNING id`,
      [environment.id || null, environment.name, environment.base_url, environment.allowed_hosts, environment.workers || null,
        environment.openai_base_url || null, environment.midscene_model_name || null, environment.midscene_model_family || null,
        Boolean(environment.is_default), userId, encryptedKey],
    );
    if (!result.rowCount) throw new Error('找不到可编辑的运行环境。');
    await client.query('COMMIT');
    return result.rows[0].id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** 读取用户的用例和有序步骤，可复用调用方的连接返回事务内的结果。 */
export async function listCases(userId, database = getPool()) {
  const result = await database.query(
    `SELECT c.id, c.name, c.mode, c.prompt, c.updated_at, c.updated_at::text AS case_version,
            COALESCE(json_agg(json_build_object('action', s.action, 'selector', s.selector, 'value', s.value) ORDER BY s.step_order)
              FILTER (WHERE s.id IS NOT NULL), '[]') AS steps
     FROM test_cases c LEFT JOIN test_case_steps s ON s.case_id = c.id
     WHERE c.owner_id = $1 GROUP BY c.id ORDER BY c.updated_at DESC`, [userId],
  );
  return result.rows;
}

/** 复用同一连接提交用例和运行快照，两个写入任一失败都可以回滚。 */
export async function withWorkbenchTransaction(operation) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** 编辑器收到此异常时保留草稿，并提示用户先处理更新冲突。 */
export class CaseVersionConflict extends Error {
  constructor() {
    super('用例已在其他页面更新，请刷新后再提交。');
  }
}

/** 在调用方事务内保存用例和有序步骤，冲突 ID 不会修改其他归属的步骤。 */
export async function writeCase(client, userId, testCase, caseVersion) {
  if (caseVersion) {
    // 版本比较和后续步骤写入使用同一锁，避免两个页面同时比较后覆盖对方。
    const { rows: [current] } = await client.query(
      'SELECT updated_at::text AS case_version FROM test_cases WHERE id = $1 AND owner_id = $2 FOR UPDATE',
      [testCase.id, userId],
    );
    if (current?.case_version !== caseVersion) throw new CaseVersionConflict();
  }
  const { rows: [saved] } = await client.query(
    `INSERT INTO test_cases (id, name, mode, prompt, owner_id) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, mode = EXCLUDED.mode, prompt = EXCLUDED.prompt,
       updated_at = clock_timestamp()
     WHERE test_cases.owner_id = EXCLUDED.owner_id RETURNING updated_at, updated_at::text AS case_version`,
    [testCase.id, testCase.name, testCase.mode || 'manual', testCase.prompt || '', userId],
  );
  if (!saved) throw new Error('用例编号已使用，无法保存当前用例。');
  await client.query('DELETE FROM test_case_steps WHERE case_id = $1', [testCase.id]);
  for (const [index, step] of (testCase.steps || []).entries()) {
    await client.query('INSERT INTO test_case_steps (case_id, step_order, action, selector, value) VALUES ($1, $2, $3, $4, $5)',
      [testCase.id, index, step.action, step.selector || '', step.value || '']);
  }
  return { ...testCase, ...saved };
}

/** 单独保存时也复用原子写入，并返回本次保存对应的版本。 */
export async function saveCase(userId, testCase, caseVersion) {
  return withWorkbenchTransaction((client) => writeCase(client, userId, testCase, caseVersion));
}

/** 用例仍是工作流的一部分时，提示用户先调整该工作流。 */
export class CaseInUseConflict extends Error {
  constructor(workflowName) {
    const workflow = workflowName ? `工作流「${workflowName}」` : '已保存的工作流';
    super(`用例仍被${workflow}引用，请先移除引用再删除。`);
  }
}

/** 删除当前用户未被引用的用例及步骤，返回剩余用例。缺少目标时返回 null。 */
export async function deleteCase(userId, caseId, caseVersion) {
  return withWorkbenchTransaction(async (client) => {
    // 先锁定用例行，再检查版本和引用。工作流新增引用的外键检查需要取得同一行的锁。
    const { rows: [current] } = await client.query(
      'SELECT updated_at::text AS case_version FROM test_cases WHERE id = $1 AND owner_id = $2 FOR UPDATE',
      [caseId, userId],
    );
    if (!current) return null;
    if (caseVersion && current.case_version !== caseVersion) throw new CaseVersionConflict();

    // 即使历史数据存在跨用户引用，也要保护关联，同时避免在提示中泄露其他用户的工作流名称。
    const { rows: [workflow] } = await client.query(
      `SELECT CASE WHEN w.owner_id = $2 THEN w.name END AS name
       FROM workflow_cases wc JOIN workflows w ON w.id = wc.workflow_id
       WHERE wc.case_id = $1 ORDER BY (w.owner_id = $2) DESC, w.id LIMIT 1`,
      [caseId, userId],
    );
    if (workflow) throw new CaseInUseConflict(workflow.name);

    // 步骤随用例级联清理，运行记录通过独立快照继续保留。
    await client.query('DELETE FROM test_cases WHERE id = $1 AND owner_id = $2', [caseId, userId]);
    return listCases(userId, client);
  });
}

/** 读取工作流及其有序用例引用。 */
export async function listWorkflows(userId) {
  const result = await getPool().query(
    `SELECT w.id, w.name, w.module,
            COALESCE(array_agg(wc.case_id ORDER BY wc.step_order) FILTER (WHERE wc.case_id IS NOT NULL), '{}') AS case_ids
     FROM workflows w LEFT JOIN workflow_cases wc ON wc.workflow_id = w.id
     WHERE w.owner_id = $1 GROUP BY w.id ORDER BY w.updated_at DESC`, [userId],
  );
  return result.rows.map((row) => ({ id: row.id, name: row.name, module: row.module, caseIds: row.case_ids }));
}

/** 以事务保存工作流及其有序关联，避免删除用例后留下半个工作流。 */
export async function saveWorkflow(userId, workflow) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO workflows (id, name, module, owner_id) VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, module = EXCLUDED.module, updated_at = now() WHERE workflows.owner_id = EXCLUDED.owner_id`,
      [workflow.id, workflow.name, workflow.module, userId]);
    await client.query('DELETE FROM workflow_cases WHERE workflow_id = $1', [workflow.id]);
    for (const [index, caseId] of workflow.caseIds.entries()) {
      await client.query('INSERT INTO workflow_cases (workflow_id, case_id, step_order) VALUES ($1, $2, $3)', [workflow.id, caseId, index]);
    }
    await client.query('COMMIT');
    return (await listWorkflows(userId)).find((item) => item.id === workflow.id);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** 根据 ID 批量读取已保存用例，运行器只使用数据库快照。 */
export async function findCases(userId, ids) {
  const cases = await listCases(userId);
  return ids.map((id) => cases.find((testCase) => testCase.id === id));
}

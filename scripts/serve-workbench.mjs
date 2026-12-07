// 本地用例工作台服务：通过 PostgreSQL 持久化业务数据，并提供固定的 Playwright 执行入口。
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  CaseInUseConflict,
  CaseVersionConflict,
  deleteCase,
  findCases,
  getBootstrap,
  getEnvironmentApiKey,
  getPool,
  initializeDatabase,
  listCases,
  listWorkflows,
  saveCase,
  saveEnvironment,
  saveWorkflow,
} from './workbench-db.mjs';

import { getRetrySnapshot, getRun, getRunStats, listRuns, lockRunQueue, recoverRunQueue } from './workbench-runs-db.mjs';
import { runDirectory } from './workbench-runner.mjs';
import { createRunQueue } from './workbench-queue.mjs';
import {
  discoverModels, matchModelFamily, ModelGatewayError, normalizeModelApiKey, normalizeModelGateway, SUPPORTED_MODEL_FAMILIES,
} from './workbench-models.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.WORKBENCH_PORT || 4174);
let queue;
let currentUser;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// 工作台服务启动时统一读取本地数据库和运行环境配置，避免只在 Playwright 进程中加载 .env。
dotenv.config({ path: path.join(root, '.env') });

/** 仅接受受限工作流结构，且所有引用必须属于当前用户已保存的用例。 */
function validateWorkflow(workflow, cases) {
  return Boolean(workflow
    && typeof workflow.id === 'string' && /^[a-z0-9-]{1,64}$/.test(workflow.id)
    && typeof workflow.name === 'string' && workflow.name.trim() && workflow.name.length <= 120
    && typeof workflow.module === 'string' && workflow.module.trim() && workflow.module.length <= 60
    && Array.isArray(workflow.caseIds) && workflow.caseIds.length >= 2 && workflow.caseIds.length <= 30
    && new Set(workflow.caseIds).size === workflow.caseIds.length
    && workflow.caseIds.every((id) => cases.some((testCase) => testCase.id === id)));
}

/** 校验手工步骤或语义步骤；两种模式共用同一个数据库用例表。 */
function validateCase(testCase) {
  if (!testCase || typeof testCase.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(testCase.id)) return false;
  if (typeof testCase.name !== 'string' || !testCase.name.trim() || testCase.name.length > 120) return false;
  if (testCase.mode === 'semantic') return typeof testCase.prompt === 'string' && Boolean(testCase.prompt.trim()) && testCase.prompt.length <= 4000;
  if (testCase.mode && testCase.mode !== 'manual') return false;
  const allowed = new Set(['goto', 'click', 'fill', 'assertVisible', 'assertText']);
  return Array.isArray(testCase.steps) && testCase.steps.length >= 1 && testCase.steps.length <= 30
    && testCase.steps.every((step) => allowed.has(step?.action)
      && typeof step.value === 'string' && step.value.length <= 2000
      && (step.action !== 'goto' || /^\/(?!\/)/.test(step.value))
      && (step.action === 'goto' || (typeof step.selector === 'string' && step.selector.length <= 500)));
}

/** 统一草稿与持久化快照的字段，隐藏的语义或手工数据不参与另一种表达方式。 */
function normalizeCase(testCase) {
  const semantic = testCase.mode === 'semantic';
  return {
    id: testCase.id,
    name: testCase.name.trim(),
    mode: semantic ? 'semantic' : 'manual',
    prompt: semantic ? testCase.prompt.trim() : '',
    steps: semantic ? [] : testCase.steps.map(({ action, selector, value }) => ({
      action,
      selector: action === 'goto' ? '' : selector,
      value: ['goto', 'fill', 'assertText'].includes(action) ? value : '',
    })),
  };
}

/** 校验前端可编辑的环境配置；网关 URL 和凭据随后单独规范化。 */
function validateEnvironment(environment) {
  return Boolean(environment
    && (environment.id == null || (typeof environment.id === 'string' && uuid.test(environment.id)))
    && typeof environment.name === 'string' && environment.name.trim() && environment.name.length <= 80
    && typeof environment.base_url === 'string' && /^https?:\/\/[^\s]+$/i.test(environment.base_url)
    && Array.isArray(environment.allowed_hosts) && environment.allowed_hosts.every((host) => typeof host === 'string' && /^[a-z0-9.-]+$/i.test(host))
    && (environment.workers === null || environment.workers === undefined || (Number.isInteger(environment.workers) && environment.workers > 0))
    && (environment.midscene_model_name == null || (typeof environment.midscene_model_name === 'string' && environment.midscene_model_name.length <= 120))
    && (environment.midscene_model_family == null || (typeof environment.midscene_model_family === 'string'
      && (!environment.midscene_model_family.trim() || SUPPORTED_MODEL_FAMILIES.has(environment.midscene_model_family.trim())))));
}

/** 限制敏感操作的来源；本机命令行请求可省略 Origin。 */
function isLocalWorkbenchRequest(request) {
  const { host, origin } = request.headers;
  const originMatches = !origin || origin === `http://${host}`;
  return originMatches && (host === `127.0.0.1:${port}` || host === `localhost:${port}`);
}

/** 凭据接口要求本机工作台发出的 JSON 请求。 */
function acceptsEnvironmentRequest(request) {
  return isLocalWorkbenchRequest(request)
    && request.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json';
}

/** 复用数据库中绑定当前地址的密钥，或者使用用户这次输入的新密钥。 */
async function fetchEnvironmentModels(userId, input) {
  if (!input || (input.id != null && (typeof input.id !== 'string' || !uuid.test(input.id)))) {
    throw new ModelGatewayError('运行环境编号无效。');
  }
  const gateway = normalizeModelGateway(input.openai_base_url);
  const enteredKey = normalizeModelApiKey(input.openai_api_key);
  const apiKey = enteredKey || (gateway && input.id ? await getEnvironmentApiKey(userId, input.id, gateway) : '');
  return discoverModels(gateway, apiKey);
}

/** 保存时也执行模型族匹配，支持对网关别名显式指定 Midscene 模型族。 */
async function persistEnvironment(userId, input) {
  if (!validateEnvironment(input)) throw new ModelGatewayError('环境配置不正确，请检查名称、地址、并发数和模型。', 400);
  const gateway = normalizeModelGateway(input.openai_base_url);
  const apiKey = normalizeModelApiKey(input.openai_api_key);
  const modelName = input.midscene_model_name?.trim() || '';
  const modelFamily = input.midscene_model_family?.trim() || matchModelFamily(modelName);
  if (apiKey && !(gateway && modelName && modelFamily)) {
    throw new ModelGatewayError('请填写 API URL，选择模型及其 Midscene 模型族后再保存密钥。', 400);
  }
  const environmentId = await saveEnvironment(userId, {
    ...input, openai_base_url: gateway, openai_api_key: apiKey, midscene_model_name: modelName, midscene_model_family: modelFamily,
  });
  return { ...await getBootstrap(userId), environmentId };
}

/** 发送 JSON 响应，统一 API 的编码和错误格式。 */
function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

/** 限制请求体大小，避免本地工作台被异常大请求占满内存。 */
async function requestJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 65_536) throw new Error('请求内容过大');
  }
  return JSON.parse(body || '{}');
}

const artifactTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.zip': 'application/zip', '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webm': 'video/webm', '.woff2': 'font/woff2',
};

/** 只读取目标报告目录中的普通文件，并为首次无报告和缺失产物返回 404。 */
async function serveReport(response, directory, name) {
  const file = path.resolve(directory, name);
  const info = file.startsWith(directory + path.sep) && await stat(file).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (!info?.isFile()) { response.writeHead(404).end('报告文件暂不可用'); return; }
  response.writeHead(200, {
    'content-type': artifactTypes[path.extname(file)] || 'application/octet-stream',
    'content-length': info.size,
  });
  await pipeline(createReadStream(file), response);
}

/** 返回当前日志的大块增量，让浏览器避免重复下载已有内容。 */
async function serveRunLog(response, runId, offset) {
  const file = path.join(runDirectory(runId), 'run.log');
  const log = await open(file, 'r').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  try {
    const total = log ? (await log.stat()).size : 0;
    if (offset === null) {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': total });
      if (!total) { response.end(); return; }
      await pipeline(log.createReadStream({ start: 0, end: total - 1, autoClose: false }), response);
      return;
    }
    const start = Math.min(Number(offset), total);
    const buffer = Buffer.alloc(Math.min(total - start, 32 * 1024));
    const bytesRead = buffer.length ? (await log.read(buffer, 0, buffer.length, start)).bytesRead : 0;
    sendJson(response, 200, { bytes: buffer.subarray(0, bytesRead).toString('base64'), offset: start + bytesRead, total });
  } finally {
    await log?.close();
  }
}

/** 校验并冻结选中的资产，异步运行即使排队也使用本次提交时的版本。 */
async function submitRun(request, response, synchronous) {
  const body = await requestJson(request);
  const hasDraft = Object.hasOwn(body, 'draft');
  if (hasDraft && (body.workflowId || body.ids || !validateCase(body.draft) || body.id !== body.draft.id)) {
    sendJson(response, 400, { error: '请检查用例名称和步骤，再保存并运行。' }); return;
  }
  const draft = hasDraft ? normalizeCase(body.draft) : null;
  const workflow = body.workflowId && (await listWorkflows(currentUser.id)).find((item) => item.id === body.workflowId);
  if (body.workflowId && !workflow) { sendJson(response, 404, { error: '找不到要运行的工作流。' }); return; }
  const ids = workflow?.caseIds || (Array.isArray(body.ids) ? body.ids : [body.id]);
  if (!ids.length || ids.length > 30 || ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length) {
    sendJson(response, 400, { error: '请选择 1 到 30 个不重复的用例。' }); return;
  }
  const testCases = draft ? [draft] : await findCases(currentUser.id, ids);
  if (testCases.some((testCase) => !testCase)) {
    sendJson(response, 404, { error: '组合中有用例已不存在，请刷新后重试。' }); return;
  }
  // 已打开编辑器的保存版若被另一页面更新，提示刷新以免运行与当前页面不符的版本。
  if (!draft && body.caseVersion && (testCases.length !== 1 || testCases[0].case_version !== body.caseVersion)) {
    sendJson(response, 409, { error: '用例已在其他页面更新，请刷新后再运行。' }); return;
  }
  const { environments } = await getBootstrap(currentUser.id);
  const environment = body.environmentId
    ? environments.find((item) => item.id === body.environmentId)
    : environments.find((item) => item.is_default);
  if (!environment) { sendJson(response, 400, { error: '选择的运行环境不可用，请在运行设置中检查。' }); return; }
  const name = workflow?.name || (testCases.length === 1 ? testCases[0].name : '组合运行');
  const ticket = await queue.submit({ name, environment, cases: testCases, draft, caseVersion: body.caseVersion });
  if (synchronous) sendJson(response, 200, await ticket.completion);
  else sendJson(response, 202, { runId: ticket.id, savedCase: ticket.savedCase });
}

/** 读取页面、报告或 API；所有业务数据接口都走 PostgreSQL 数据访问层。 */
async function handleRequest(request, response) {
  const url = new URL(request.url || '/', `http://127.0.0.1:${port}`);
  if (request.method === 'GET' && url.pathname === '/api/bootstrap') {
    sendJson(response, 200, await getBootstrap(currentUser.id)); return;
  }
  if (request.method === 'GET' && url.pathname === '/api/run-stats') {
    sendJson(response, 200, await getRunStats(currentUser.id)); return;
  }
  if (request.method === 'GET' && url.pathname === '/api/runs') {
    const environmentId = url.searchParams.get('environmentId');
    const caseId = url.searchParams.get('caseId');
    const page = Number(url.searchParams.get('page') ?? 1);
    if ((environmentId && !uuid.test(environmentId)) || !Number.isSafeInteger(page) || page < 1 || page > 100000) {
      sendJson(response, 400, { error: '运行筛选参数不正确。' }); return;
    }
    sendJson(response, 200, await listRuns(currentUser.id, { environmentId, caseId, page })); return;
  }
  const runResource = url.pathname.match(/^\/api\/runs\/([^/]+)(?:\/(log|cancel|retry))?$/);
  if (runResource && uuid.test(runResource[1])) {
    const [, id, action] = runResource;
    const run = await getRun(currentUser.id, id);
    if (!run) { sendJson(response, 404, { error: '找不到该次运行。' }); return; }
    if (request.method === 'GET' && !action) { sendJson(response, 200, run); return; }
    if (request.method === 'GET' && action === 'log') {
      const offset = url.searchParams.get('offset');
      if (offset !== null && (!/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset)))) {
        sendJson(response, 400, { error: '日志偏移量无效。' }); return;
      }
      await serveRunLog(response, run.id, offset); return;
    }
    if (request.method === 'POST' && action === 'cancel') {
      const accepted = await queue.cancel(run.id);
      sendJson(response, accepted ? 202 : 409, accepted ? { runId: run.id } : { error: '运行已结束，无法取消。' }); return;
    }
    if (request.method === 'POST' && action === 'retry') {
      const snapshot = await getRetrySnapshot(currentUser.id, run.id);
      if (!snapshot?.cases?.length) { sendJson(response, 409, { error: '该次运行没有可重跑的失败用例。' }); return; }
      const ticket = await queue.submit({
        ...snapshot,
        name: `重跑失败项 · ${snapshot.name.replace(/^(?:重跑失败项 · )+/, '')}`,
        retryOf: run.id,
      });
      sendJson(response, 202, { runId: ticket.id }); return;
    }
  }
  if (request.method === 'POST' && ['/api/run', '/api/runs'].includes(url.pathname)) {
    await submitRun(request, response, url.pathname === '/api/run'); return;
  }
  if (request.method === 'GET' && url.pathname === '/api/cases') {
    sendJson(response, 200, { cases: await listCases(currentUser.id) }); return;
  }
  if (request.method === 'POST' && url.pathname === '/api/cases') {
    const testCase = await requestJson(request);
    if (!validateCase(testCase)) { sendJson(response, 400, { error: '用例格式不正确，或步骤超过 30 个。' }); return; }
    const savedCase = await saveCase(currentUser.id, normalizeCase(testCase), testCase.caseVersion);
    sendJson(response, 200, { cases: await listCases(currentUser.id), savedCase }); return;
  }
  const caseResource = url.pathname.match(/^\/api\/cases\/([^/]+)$/);
  if (request.method === 'DELETE' && caseResource) {
    if (!isLocalWorkbenchRequest(request)) {
      sendJson(response, 403, { error: '请从本机工作台删除用例。' }); return;
    }
    // 解码路径以兼容旧数据导入的编号，并拦截 PostgreSQL 不支持的空字节。
    let caseId;
    try { caseId = decodeURIComponent(caseResource[1]); }
    catch { sendJson(response, 400, { error: '用例编号无效。' }); return; }
    if (caseId.includes('\0')) { sendJson(response, 400, { error: '用例编号无效。' }); return; }
    const cases = await deleteCase(currentUser.id, caseId, request.headers['x-case-version']);
    if (!cases) { sendJson(response, 404, { error: '该用例已不存在，请刷新列表。' }); return; }
    sendJson(response, 200, { cases }); return;
  }
  if (request.method === 'POST' && (url.pathname === '/api/environments' || url.pathname === '/api/environments/models')) {
    response.setHeader('cache-control', 'no-store');
    if (!acceptsEnvironmentRequest(request)) { sendJson(response, 400, { error: '请从本机工作台提交 JSON 配置。' }); return; }
    const input = await requestJson(request).catch(() => null);
    try {
      const result = url.pathname.endsWith('/models')
        ? await fetchEnvironmentModels(currentUser.id, input)
        : await persistEnvironment(currentUser.id, input);
      sendJson(response, 200, result);
    } catch (error) {
      // 网关错误已脱敏；数据库和其他内部异常不直接返回给浏览器。
      if (error instanceof ModelGatewayError) sendJson(response, error.status, { error: error.message });
      else sendJson(response, 500, { error: '无法处理环境配置，请检查工作台数据库或重新填写模型 API Key。' });
    }
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/workflows') {
    sendJson(response, 200, { workflows: await listWorkflows(currentUser.id) }); return;
  }
  if (request.method === 'POST' && url.pathname === '/api/workflows') {
    const workflow = await requestJson(request); const cases = await listCases(currentUser.id);
    if (!validateWorkflow(workflow, cases)) { sendJson(response, 400, { error: '工作流格式不正确，请检查分类和用例选择。' }); return; }
    await saveWorkflow(currentUser.id, workflow);
    sendJson(response, 200, { workflows: await listWorkflows(currentUser.id) }); return;
  }
  if (request.method === 'GET' && (['/', '/index.html', '/cases', '/workflows', '/storage', '/reports', '/settings'].includes(url.pathname)
    || /^\/cases\/edit\/(?:new|[a-z0-9-]+)$/.test(url.pathname))) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(await readFile(path.join(root, 'public', 'workbench.html'))); return;
  }
  if (request.method === 'GET' && url.pathname.startsWith('/report/')) {
    const [, , candidateId, ...segments] = url.pathname.split('/');
    if (uuid.test(candidateId)) {
      const run = await getRun(currentUser.id, candidateId);
      if (!run?.has_report) { response.writeHead(404).end('报告暂不可用'); return; }
      await serveReport(response, path.join(runDirectory(run.id), 'html'), segments.join('/')); return;
    }
    // 保留已有 smoke 报告地址，新的工作台运行通过编号打开。
    await serveReport(response, path.join(root, 'playwright-report'), url.pathname.slice('/report/'.length)); return;
  }
  response.writeHead(404).end('Not found');
}

/** 服务持有数据库级调度锁，恢复队列后才接受新任务。 */
async function start() {
  currentUser = await initializeDatabase();
  const lock = await lockRunQueue(currentUser.id);
  queue = createRunQueue(currentUser.id, await recoverRunQueue(currentUser.id));
  const server = createServer(async (request, response) => {
    try { await handleRequest(request, response); }
    catch (error) {
      if (!response.headersSent && !response.destroyed) {
        // 用例版本或工作流引用冲突由界面直接提示，用户可刷新或调整引用后再操作。
        const conflict = error instanceof CaseVersionConflict || error instanceof CaseInUseConflict;
        sendJson(response, conflict ? 409 : 500, { error: error.message || '工作台请求失败' });
      }
    }
  });
  server.listen(port, '127.0.0.1', () => {
    queue.wake();
    process.stdout.write(`用例工作台已启动：http://127.0.0.1:${port}\n`);
  });

  let stopping = false;
  /** 等运行器释放浏览器再关闭数据库，排队任务保留在台账中。 */
  async function stop() {
    if (stopping) return;
    stopping = true;
    server.close();
    await queue.close();
    lock.release(true);
    await getPool().end();
  }
  lock.once('error', (error) => { process.stderr.write(`${error.message}\n`); void stop(); });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

start().catch((error) => { process.stderr.write(`工作台启动失败：${error.message}\n`); process.exit(1); });

// 工作台运行器：启动隔离输出目录的 Playwright，并在子进程结束前渲染逐用例结果。
import { spawn } from 'node:child_process';
import { open, mkdir, stat, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRunApiKey } from './workbench-db.mjs';
import { normalizeModelGateway, SUPPORTED_MODEL_FAMILIES } from './workbench-models.mjs';
import { finishRun, recordRunCase, startRun } from './workbench-runs-db.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'node_modules', '@playwright', 'test', 'cli.js');

/** 使用服务生成的运行编号定位私有运行目录，供执行和报告读取复用。 */
export function runDirectory(runId) {
  return path.join(root, 'workbench-runs', runId);
}

/** 在启动 Playwright 前检查外部目标白名单，避免用户只看到框架堆栈而不知道如何修复环境配置。 */
function getEnvironmentRunError(environment) {
  let target;
  try {
    target = new URL(environment.base_url);
  } catch {
    return '运行环境地址无效，请在运行设置中检查目标应用地址。';
  }
  const allowedHosts = (environment.allowed_hosts || []).map((host) => host.trim().toLowerCase());
  // 外部环境必须由使用者明确授权目标主机；绝不因 base_url 已填写就自动扩大白名单。
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return '运行环境地址必须使用 HTTP 或 HTTPS，请在运行设置中检查目标应用地址。';
  }
  if (target.origin !== 'http://127.0.0.1:4173' && !allowedHosts.includes(target.hostname.toLowerCase())) {
    return `目标主机 ${target.hostname} 未加入允许主机，请在“运行设置”中将该主机加入允许列表后重试。`;
  }
  return null;
}

/** 按运行时的网关取得密钥，只有地址与进程网关一致时才使用旧的全局配置。 */
async function getRunModelConfig(runId, environment) {
  const globalUrl = process.env.MIDSCENE_MODEL_BASE_URL?.trim() || process.env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1';
  let globalGateway;
  try { globalGateway = normalizeModelGateway(globalUrl); } catch { /* 自定义网关仍可独立使用。 */ }
  const gateway = normalizeModelGateway(environment.openai_base_url) || globalGateway;
  const sameGateway = gateway && gateway === globalGateway;
  const savedKey = gateway ? await getRunApiKey(runId, gateway) : '';
  return {
    gateway,
    apiKey: savedKey || (sameGateway ? process.env.MIDSCENE_MODEL_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim() : ''),
    hasSavedKey: Boolean(savedKey),
    name: environment.midscene_model_name?.trim() || (sameGateway ? process.env.MIDSCENE_MODEL_NAME?.trim() : ''),
    family: environment.midscene_model_family?.trim() || (sameGateway ? process.env.MIDSCENE_MODEL_FAMILY?.trim() : ''),
  };
}

/** 语义用例在启动子进程前提示漏填项目，并校验当前 SDK 是否支持选定模型族。 */
function getRunModelError(model) {
  if (!model.gateway || !model.apiKey || !model.name || !model.family) {
    return '语义用例需要模型 API URL、API Key、模型名称和 Midscene 模型族，请在“运行设置”中完成配置。';
  }
  return SUPPORTED_MODEL_FAMILIES.has(model.family) ? null
    : `模型族 ${model.family} 不受当前 Midscene 版本支持，请在“运行设置”检查模型族。`;
}

/** 保留全局 SDK 选项，同时将数据库凭据固定在当前环境的网关和认证头。 */
function getModelInitConfig(model) {
  const rawConfig = process.env.MIDSCENE_MODEL_INIT_CONFIG_JSON || process.env.MIDSCENE_OPENAI_INIT_CONFIG_JSON;
  if (!model?.hasSavedKey || !rawConfig) return process.env.MIDSCENE_MODEL_INIT_CONFIG_JSON || '';
  let options;
  try { options = JSON.parse(rawConfig); }
  catch { throw new Error('Midscene SDK 初始化配置不是有效的 JSON。'); }
  if (!options || typeof options !== 'object' || Array.isArray(options)) return '{}';
  const { baseURL, apiKey, defaultHeaders, extra_headers, extraHeaders, ...rest } = options;
  const headers = defaultHeaders ?? extra_headers ?? extraHeaders;
  const safeHeaders = Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== 'authorization'));
  return JSON.stringify({ ...rest, defaultHeaders: safeHeaders });
}

/** 归档完整进程输出并通过 IPC 串行写入用例事件，确保结束状态晚于最后一个用例。 */
function spawnPlaywright(directory, testCases, environment, { model, semanticError }, runId, appendLog, signal) {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(process.execPath, [cli, 'test', 'tests/workbench-case.spec.ts', '--project=workbench'], {
      cwd: root,
      detached: useProcessGroup,
      env: {
        ...process.env,
        APP_BASE_URL: environment.base_url,
        APP_ALLOWED_HOSTS: (environment.allowed_hosts || []).join(','),
        PLAYWRIGHT_WORKERS: environment.workers ? String(environment.workers) : '',
        // SDK 新旧变量一并设置，避免继承的全局变量覆盖所选环境配置。
        OPENAI_BASE_URL: model?.gateway || '',
        MIDSCENE_MODEL_BASE_URL: model?.gateway || '',
        OPENAI_API_KEY: model?.apiKey || '',
        MIDSCENE_MODEL_API_KEY: model?.apiKey || '',
        MIDSCENE_MODEL_INIT_CONFIG_JSON: model?.initConfig || '',
        MIDSCENE_MODEL_NAME: model?.name || '',
        MIDSCENE_MODEL_FAMILY: model?.family || '',
        MIDSCENE_DANGEROUSLY_PRINT_ALL_CONFIG: '',
        WORKBENCH_RUN_DIR: directory,
        // Midscene 自己生成的诊断文件也随运行编号归档。
        MIDSCENE_RUN_DIR: path.join(directory, 'midscene'),
        WORKBENCH_SEMANTIC_ERROR: semanticError || '',
        PLAYWRIGHT_CASE_IDS: JSON.stringify(testCases.map((testCase) => testCase.id)),
        PLAYWRIGHT_CASES_JSON: '',
        PLAYWRIGHT_CASES_FILE: path.join(directory, 'input.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let killTimer;
    /** 取消执行时要终止 Playwright worker 与浏览器，而不仅是 CLI 进程。 */
    function terminate(signalName) {
      if (!child.pid) return;
      try {
        if (useProcessGroup) process.kill(-child.pid, signalName);
        else child.kill(signalName);
      } catch (error) {
        if (error.code !== 'ESRCH') process.stderr.write(`${error.message}\n`);
      }
    }
    /** 先给 CLI 留出生成报告和清理浏览器的机会，再终止遗留进程。 */
    function cancel() {
      // SIGINT 由 Playwright 处理，以便保留已产生的诊断；超时后终止完整进程组。
      child.kill('SIGINT');
      killTimer = setTimeout(() => terminate('SIGKILL'), 4000);
      killTimer.unref();
    }
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();

    let writes = Promise.resolve();
    let writeError;
    let spawnError;
    // 处理浏览器缓冲区的数据时保留原始字节，避免在 UTF-8 字符中间切割产生乱码。
    const enqueueWrite = (write) => {
      writes = writes.then(write).catch((error) => { writeError ??= error; });
    };
    child.stdout.on('data', (data) => enqueueWrite(() => appendLog(data)));
    child.stderr.on('data', (data) => enqueueWrite(() => appendLog(data)));
    child.on('message', (event) => {
      // 主动中止引发的 Playwright 断开不属于业务断言失败。
      if (!signal.aborted) enqueueWrite(() => recordRunCase(runId, event));
    });
    child.once('error', (error) => { spawnError = error; });
    child.once('close', async (code) => {
      signal.removeEventListener('abort', cancel);
      clearTimeout(killTimer);
      if (signal.aborted) terminate('SIGKILL');
      await writes;
      const error = spawnError || writeError;
      if (error) reject(error);
      else resolve(code === 0);
    });
  });
}

/** 执行单次运行并独立留存其产物；同步调用兼容返回日志尾部。 */
export async function executeRun(runId, testCases, environment, signal) {
  if (!await startRun(runId)) return { passed: false, output: '运行已结束。', runId };
  const directory = runDirectory(runId);
  let failure = getEnvironmentRunError(environment);
  let output = '';
  let passed = false;
  let log;
  /** 更新磁盘日志与兼容响应的尾部，完整日志仅从磁盘读取。 */
  async function appendLog(data) {
    await log.appendFile(data);
    output = (output + data.toString()).slice(-12_000);
  }
  try {
    await mkdir(directory, { recursive: true });
    log = await open(path.join(directory, 'run.log'), 'a', 0o600);
    let model = null;
    let semanticError = null;
    // 领取运行后才读取凭据；模型配置失败只影响语义用例，手工步骤仍可运行。
    if (!failure && !signal.aborted && testCases.some(({ mode }) => mode === 'semantic')) {
      try {
        const config = await getRunModelConfig(runId, environment);
        semanticError = getRunModelError(config);
        if (!semanticError) model = { ...config, initConfig: getModelInitConfig(config) };
      } catch {
        semanticError = '无法加载已保存的模型配置，请在运行设置中检查 API URL 和 API Key。';
      }
    }
    if (!failure && !signal.aborted) {
      // 大型工作流的步骤快照可能超过系统对环境变量长度的限制。
      await writeFile(path.join(directory, 'input.json'), JSON.stringify(testCases), { mode: 0o600 });
      passed = await spawnPlaywright(directory, testCases, environment, { model, semanticError }, runId, appendLog, signal);
      if (!passed && /status:\s*502\b|502 服务暂时不可用/.test(output)) {
        failure = 'Midscene 模型网关返回 HTTP 502（服务暂时不可用）。请检查网关上游状态后重试。';
      }
    }
    if (signal.aborted) failure = '运行已取消。';
    if (failure) await appendLog(Buffer.from(failure + '\n'));
  } catch (error) {
    passed = false;
    failure = `无法完成测试：${error.message}`;
    if (log) await appendLog(Buffer.from(failure + '\n')).catch(() => {});
  } finally {
    await log?.close().catch(() => {});
    await rm(path.join(directory, 'input.json'), { force: true }).catch(() => {});
    const hasReport = await stat(path.join(directory, 'html', 'index.html')).then(() => true, () => false);
    await finishRun(runId, signal.aborted ? 'cancelled' : passed ? 'passed' : 'failed', failure, hasReport);
  }
  return { passed: passed && !signal.aborted, output: output || failure || '', runId };
}

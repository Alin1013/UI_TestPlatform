// 工作台运行器：启动隔离输出目录的 Playwright，并在子进程结束前渲染逐用例结果。
import { spawn } from 'node:child_process';
import { open, mkdir, stat, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_FAMILY_VALUES } from '@midscene/shared/env';
import { finishRun, recordRunCase, startRun } from './workbench-runs-db.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'node_modules', '@playwright', 'test', 'cli.js');
export const SUPPORTED_MODEL_FAMILIES = new Set(MODEL_FAMILY_VALUES);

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

/** 语义配置作为单用例错误处理，混合工作流仍可运行手工步骤。 */
function getSemanticConfigurationError(environment) {
  // API key 只能从服务端继承；模型名可按当前环境覆盖全局默认值，避免环境设置被错误判为空。
  const missing = [];
  if (!process.env.OPENAI_API_KEY?.trim()) missing.push('OPENAI_API_KEY');
  if (!(environment.midscene_model_name?.trim() || process.env.MIDSCENE_MODEL_NAME?.trim())) missing.push('MIDSCENE_MODEL_NAME');
  const modelFamily = environment.midscene_model_family?.trim() || process.env.MIDSCENE_MODEL_FAMILY?.trim();
  if (!modelFamily) {
    return '语义用例缺少模型族配置：请在“运行设置”填写模型族（例如 gpt-5），或在 .env 设置 MIDSCENE_MODEL_FAMILY 后重启工作台。';
  }
  if (!SUPPORTED_MODEL_FAMILIES.has(modelFamily)) {
    return `模型族 ${modelFamily} 不受当前 Midscene 版本支持，请在“运行设置”检查模型族。`;
  }
  if (missing.length) return `语义用例缺少模型配置：${missing.join(', ')}。请在 .env 中设置后重启工作台。`;
  return null;
}

/** 归档完整进程输出并通过 IPC 串行写入用例事件，确保结束状态晚于最后一个用例。 */
function spawnPlaywright(directory, testCases, environment, runId, appendLog, signal, semanticError) {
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
        OPENAI_BASE_URL: environment.openai_base_url || process.env.OPENAI_BASE_URL || '',
        MIDSCENE_MODEL_NAME: environment.midscene_model_name || process.env.MIDSCENE_MODEL_NAME || '',
        MIDSCENE_MODEL_FAMILY: environment.midscene_model_family || process.env.MIDSCENE_MODEL_FAMILY || '',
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
  const semanticError = testCases.some(({ mode }) => mode === 'semantic')
    ? getSemanticConfigurationError(environment) : null;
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
    if (!failure && !signal.aborted) {
      // 大型工作流的步骤快照可能超过系统对环境变量长度的限制。
      await writeFile(path.join(directory, 'input.json'), JSON.stringify(testCases), { mode: 0o600 });
      passed = await spawnPlaywright(directory, testCases, environment, runId, appendLog, signal, semanticError);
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

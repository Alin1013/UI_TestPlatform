// 工作台报告器：通过 Playwright 主进程 IPC 返回逐用例的边界，运行日志仍按原格式输出。
import type { Reporter, TestCase, TestResult, TestStep } from '@playwright/test/reporter';

/** 将一个顶层用例步骤映射到已冻结的用例顺序，忽略内部 Playwright 操作。 */
function sendCaseProgress(step: TestStep, finished: boolean) {
  const match = step.category === 'test.step' && !step.parent && /^用例 (\d+) · /.exec(step.title);
  if (!match || !process.connected) return;
  process.send?.({
    position: Number(match[1]) - 1,
    status: finished ? (step.error ? 'failed' : 'passed') : 'running',
    duration: finished ? step.duration : undefined,
    error: finished ? step.error?.message : undefined,
  });
}

/** 记录用例开始与结束，不改变 Playwright 的 HTML、JUnit 和控制台报告。 */
export default class WorkbenchReporter implements Reporter {
  constructor() {
    // 服务异常退出后，独立进程组内的浏览器不能继续工作或重放业务步骤。
    // IPC 已断开时可能正在接管旧运行；在开启任何浏览器 worker 前退出。
    if (!process.connected || !process.channel) process.exit(1);
    process.once('disconnect', () => {
      if (process.platform !== 'win32') process.kill(-process.pid, 'SIGKILL');
      else process.exit(1);
    });
    process.channel.unref();
  }

  onStepBegin(_test: TestCase, _result: TestResult, step: TestStep) {
    sendCaseProgress(step, false);
  }

  onStepEnd(_test: TestCase, _result: TestResult, step: TestStep) {
    sendCaseProgress(step, true);
  }
}

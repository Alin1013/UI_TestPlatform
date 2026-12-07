// 工作台 FIFO 队列：一个调度器顺序领取任务，排队快照保存在 PostgreSQL。
import { createRun, finishRun } from './workbench-runs-db.mjs';
import { executeRun } from './workbench-runner.mjs';

/** 管理当前用户的待执行任务、正在运行的浏览器和兼容调用的完成通知。 */
export function createRunQueue(ownerId, waiting) {
  let active;
  let processing;
  let closed = false;

  /** 一次只领取一条任务，因为同一工作台会共享浏览器和演示站资源。 */
  async function drain() {
    while (waiting.length && !closed) {
      const job = waiting.shift();
      const controller = new AbortController();
      active = { job, controller };
      try {
        const result = await executeRun(job.id, job.cases, job.environment, controller.signal);
        job.complete?.(result);
      } catch (error) {
        const output = `运行记录未能正常结算：${error.message}`;
        await finishRun(job.id, 'failed', output).catch((failure) => process.stderr.write(`${failure.message}\n`));
        job.complete?.({ runId: job.id, passed: false, output });
      } finally {
        active = undefined;
      }
    }
  }

  /** 让提交请求可以立即返回编号，由后台补领刚入队的任务。 */
  function wake() {
    if (processing || closed) return;
    processing = drain().finally(() => {
      processing = undefined;
      if (waiting.length) wake();
    });
  }

  return {
    wake,

    /** 同时返回查询编号和完成通知，旧 API 可以继续等待同步结果。 */
    async submit(job) {
      if (closed) throw new Error('工作台正在关闭。');
      const { id, savedCase, snapshots } = await createRun(ownerId, job);
      let complete;
      const completion = new Promise((resolve) => { complete = resolve; });
      if (closed) complete({ runId: id, passed: false, output: '任务将在工作台重启后执行。' });
      else waiting.push({ id, environment: job.environment, cases: snapshots, complete });
      wake();
      return { id, completion, savedCase };
    },

    /** 排队任务直接取消；已开始的任务先结束进程树，再结算运行状态。 */
    async cancel(id) {
      if (active?.job.id === id) {
        active.controller.abort();
        return true;
      }
      const index = waiting.findIndex((job) => job.id === id);
      if (index === -1) return false;
      const [job] = waiting.splice(index, 1);
      try {
        await finishRun(id, 'cancelled', '已取消排队任务。');
      } catch (error) {
        waiting.splice(index, 0, job);
        wake();
        throw error;
      }
      job.complete?.({ runId: id, passed: false, output: '已取消排队任务。' });
      return true;
    },

    /** 正常退出会终止当前任务，保留未领取的队列以供下次启动。 */
    async close() {
      closed = true;
      active?.controller.abort();
      for (const job of waiting) job.complete?.({ runId: job.id, passed: false, output: '任务将在工作台重启后执行。' });
      await processing;
    },
  };
}

// 工作台执行器：重放已保存的语义描述或受限步骤，并将语义动作交给 Midscene。
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { PlaywrightAgent, type PageAgent } from '@midscene/web';

test('runs saved workbench cases in the requested composition order', async ({ page }) => {
  // 批次顺序来自工作台选择顺序；兼容旧环境变量，便于已有本地调用继续执行。
  const ids = process.env.PLAYWRIGHT_CASE_IDS
    ? JSON.parse(process.env.PLAYWRIGHT_CASE_IDS) as string[]
    : [process.env.PLAYWRIGHT_CASE_ID];
  const rawCases = process.env.PLAYWRIGHT_CASES_FILE
    ? await readFile(process.env.PLAYWRIGHT_CASES_FILE, 'utf8')
    : process.env.PLAYWRIGHT_CASES_JSON || '[]';
  const casesSnapshot = JSON.parse(rawCases);
  const testCases = ids.map((id) => casesSnapshot.find((item: { id: string }) => item.id === id));
  expect(testCases.length, '请先在用例工作台选择至少一个用例').toBeGreaterThan(0);
  expect(testCases.every(Boolean), '组合中的用例必须已保存').toBeTruthy();

  // 语义用例会串行调用模型规划多个动作并执行最终断言，因此给每条语义用例分配 3 分钟。
  // 手工用例仍按每条 1 分钟计入，同一工作流的组合时限保留 15 秒启动余量。
  const timeout = testCases.reduce<number>(
    (total, testCase) => total + (testCase.mode === 'semantic' ? 180_000 : 60_000),
    15_000,
  );
  test.setTimeout(timeout);
  const failures: unknown[] = [];

  // 维持同一页面以支持前后用例共享状态，同时让 HTML 报告识别用例边界。
  for (const [position, testCase] of testCases.entries()) {
    await test.step(`用例 ${position + 1} · ${testCase.name}`, async () => {
      if (testCase.mode === 'semantic') {
        // 语义配置错误计入本条失败，后续手工步骤仍会在同一页面执行。
        const configurationError = process.env.WORKBENCH_SEMANTIC_ERROR;
        if (configurationError) throw new Error(configurationError);
        // 语义用例只保存用户意图；每次重放都由 Midscene 基于当前页面规划动作。
        // Web 1.16 的 PlaywrightAgent 类型声明未完整继承核心 Agent 方法，运行时对象仍实现这些 API。
        const agent = new PlaywrightAgent(page) as unknown as Pick<PageAgent, 'aiAct' | 'aiAssert' | 'destroy'>;
        try {
          await agent.aiAct(testCase.prompt);
          await agent.aiAssert(`The requested scenario was completed: ${testCase.name}`);
        } finally {
          await agent.destroy();
        }
        return;
      }

      for (const step of testCase.steps as Array<{ action: string; selector?: string; value: string }>) {
        // 每个用例继续执行同一动作白名单，组合只改变顺序，不增加可执行能力。
        if (step.action === 'goto') {
          await page.goto(step.value);
        } else if (step.action === 'click') {
          await page.locator(step.selector!).click();
        } else if (step.action === 'fill') {
          await page.locator(step.selector!).fill(step.value);
        } else if (step.action === 'assertVisible') {
          await expect(page.locator(step.selector!)).toBeVisible();
        } else if (step.action === 'assertText') {
          await expect(page.locator(step.selector!)).toContainText(step.value);
        } else {
          throw new Error(`不支持的步骤：${step.action}`);
        }
      }
    }).catch((error: unknown) => { failures.push(error); });
  }
  // 延后抛出失败，让 HTML 保留全部实际执行过的用例步骤。
  if (failures.length) throw failures[0];
});

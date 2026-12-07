-- 工作台业务数据表：用例、工作流和运行环境全部由 PostgreSQL 持久化。
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'qa_engineer',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS environments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  allowed_hosts TEXT[] NOT NULL DEFAULT '{}',
  workers INTEGER,
  openai_base_url TEXT,
  -- 网关凭据仅存储服务端加密后的密文；运行历史不复制该字段。
  openai_api_key_encrypted TEXT,
  midscene_model_name TEXT,
  -- 模型名称与模型族分开保存，避免 Midscene 无法根据自定义网关名称推断视觉定位协议。
  midscene_model_family TEXT,
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT environments_workers_positive CHECK (workers IS NULL OR workers > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS environments_one_default_idx
  ON environments (created_by) WHERE is_default;

CREATE TABLE IF NOT EXISTS test_cases (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'manual',
  prompt TEXT NOT NULL DEFAULT '',
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE test_cases ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE test_cases ADD COLUMN IF NOT EXISTS prompt TEXT NOT NULL DEFAULT '';
ALTER TABLE environments ADD COLUMN IF NOT EXISTS midscene_model_family TEXT;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS openai_api_key_encrypted TEXT;

CREATE TABLE IF NOT EXISTS test_case_steps (
  id BIGSERIAL PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
  step_order INTEGER NOT NULL,
  action TEXT NOT NULL,
  selector TEXT NOT NULL DEFAULT '',
  value TEXT NOT NULL DEFAULT '',
  UNIQUE (case_id, step_order),
  CONSTRAINT test_case_steps_action_valid CHECK (action IN ('goto', 'click', 'fill', 'assertVisible', 'assertText'))
);

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  module TEXT NOT NULL,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflow_cases (
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  case_id TEXT NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
  step_order INTEGER NOT NULL,
  PRIMARY KEY (workflow_id, case_id),
  UNIQUE (workflow_id, step_order)
);

CREATE INDEX IF NOT EXISTS test_cases_owner_idx ON test_cases (owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS workflows_owner_idx ON workflows (owner_id, updated_at DESC);

-- 运行冻结所选环境与用例版本；历史记录不随之后的编辑或重跑而改变。
CREATE TABLE IF NOT EXISTS workbench_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  environment_id UUID NOT NULL,
  environment_name TEXT NOT NULL,
  environment_snapshot JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'passed', 'failed', 'cancelled')),
  failure_reason TEXT,
  has_report BOOLEAN NOT NULL DEFAULT false,
  retry_of UUID REFERENCES workbench_runs(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);

-- 用例顺序和标题从执行快照读取，报告可辨识未执行与实际失败的用例。
CREATE TABLE IF NOT EXISTS workbench_run_cases (
  run_id UUID NOT NULL REFERENCES workbench_runs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  case_id TEXT NOT NULL,
  name TEXT NOT NULL,
  case_snapshot JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'passed', 'failed', 'skipped', 'cancelled')),
  duration_ms INTEGER,
  error TEXT,
  PRIMARY KEY (run_id, position)
);

CREATE INDEX IF NOT EXISTS workbench_runs_owner_created_idx
  ON workbench_runs (owner_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS workbench_run_cases_case_idx
  ON workbench_run_cases (case_id, run_id);

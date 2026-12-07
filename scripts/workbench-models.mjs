// 工作台模型发现：读取兼容网关目录，并按当前安装的 Midscene 版本匹配模型族。
import { MODEL_FAMILY_VALUES } from '@midscene/shared/env';

export const SUPPORTED_MODEL_FAMILIES = new Set(MODEL_FAMILY_VALUES);

const maximumResponseBytes = 4 * 1024 * 1024;
const discoveryTimeoutMs = 10_000;

// 优先识别专用适配器。带供应商前缀的名称先提取模型标识，再执行这些规则。
const familyRules = [
  [/^(?:vlm-)?ui-tars-doubao-1\.5\b|^doubao-1\.5-ui-tars\b/, 'vlm-ui-tars-doubao-1.5'],
  [/^(?:vlm-)?ui-tars-doubao\b/, 'vlm-ui-tars-doubao'],
  [/^(?:vlm-)?ui-tars\b/, 'vlm-ui-tars'],
  [/^auto-?glm\b.*\bmultilingual\b/, 'auto-glm-multilingual'],
  [/^auto-?glm\b/, 'auto-glm'],
  [/^glm-(?:\d+(?:[.-]\d+)*-?)?v(?:l)?\b/, 'glm-v'],
  [/^doubao-(?:.*-)?vision\b/, 'doubao-vision'],
  [/^doubao-seed\b/, 'doubao-seed'],
  [/^qwen(?:2[.-]5)?-?vl\b/, 'qwen2.5-vl'],
  [/^qwen3-?vl\b/, 'qwen3-vl'],
  [/^qwen3[.-]5\b/, 'qwen3.5'],
  [/^qwen3[.-]6\b/, 'qwen3.6'],
  [/^qwen3[.-][78]\b/, 'qwen3'],
  [/^gemini-\d+\b/, 'gemini'],
  [/^gpt-5\b/, 'gpt-5'],
  [/^gpt-6\b/, 'gpt-6'],
  [/^deepseek-(?:v4(?:[.-]1)?-)?flash\b/, 'deepseek'],
  [/^kimi-(?:k)?3\b/, 'kimi3'],
  [/^kimi-k2[.-][56]\b|^moonshot-v1-(?:8k|32k|128k)-vision\b/, 'kimi'],
  [/^(?:xiaomi-)?mimo-v?2[.-](?:6\b|5-omni\b)/, 'xiaomi-mimo'],
  [/^jev\b/, 'jev'],
];

const nonChatModel = /(?:^|[-.])(?:embedding[s]?|rerank(?:er)?|moderation|safety|tts|asr|whisper|transcribe|audio|realtime|music|s2s|image(?:gen|generation)?|imagen|veo|vocoder|video)(?:[-.]|$)/;

/** 网关错误仅保留操作提示，避免把 URL、凭据或供应商错误正文传给浏览器。 */
export class ModelGatewayError extends Error {
  /** 由 HTTP 路由使用同一个错误类型区分输入问题、上游错误和请求超时。 */
  constructor(message, status = 400) {
    super(message);
    this.name = 'ModelGatewayError';
    this.status = status;
  }
}

/** 将普通 API 基地址和常见完整接口地址统一成 SDK 可用的基地址。 */
export function normalizeModelGateway(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return '';
  const input = typeof value === 'string' ? value.trim() : '';
  if (input.length > 2048 || !/^https?:\/\/[^/\s\\?#][^\s\\?#]*$/i.test(input) || !URL.canParse(input)) {
    throw new ModelGatewayError('API URL 必须是有效的 HTTP 或 HTTPS 地址，且不能包含账号密码、查询参数或片段。');
  }
  const parsed = new URL(input);
  if (parsed.username || parsed.password) throw new ModelGatewayError('API URL 不能包含账号或密码。');
  const pathname = parsed.pathname.replace(/(?:\/+(?:models|chat\/completions|responses))*\/*$/i, '');
  return `${parsed.origin}${pathname}`;
}

/** 密钥只允许可用于 Bearer 头的内容，留空时由调用方处理已保存的凭据。 */
export function normalizeModelApiKey(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return '';
  const key = typeof value === 'string' ? value.trim() : '';
  if (!/^[\x21-\x7e]{1,4096}$/.test(key)) {
    throw new ModelGatewayError('API Key 格式无效，请检查空格和换行。');
  }
  return key;
}

/** 分析供应商命名空间和部署标签内的模型名，调用网关时仍使用原始 ID。 */
function modelName(id) {
  return id.split('/').at(-1).toLowerCase().replace(/[_\s]+/g, '-').split(':')[0];
}

/** 仅为可辨识的模型名称推荐适配器，保留网关别名的手动选择入口。 */
export function matchModelFamily(id) {
  const name = modelName(id);
  if (nonChatModel.test(name)) return null;
  if (SUPPORTED_MODEL_FAMILIES.has(name)) return name;
  return familyRules.find(([pattern, family]) => SUPPORTED_MODEL_FAMILIES.has(family) && pattern.test(name))?.[1] ?? null;
}

/** 限制解压后的响应大小，避免网关异常时耗尽工作台进程内存。 */
async function readCatalog(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > maximumResponseBytes) throw new ModelGatewayError('模型列表响应过大，请检查 API URL。', 502);
    chunks.push(chunk);
  }
  try {
    const catalog = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (Array.isArray(catalog?.data)) return catalog.data;
  } catch {
    // 供应商有时会用 HTML 返回错误，统一在下方提示期望响应结构。
  }
  throw new ModelGatewayError('网关没有返回 OpenAI 兼容的模型列表，请检查 API URL。', 502);
}

/** 使用一次已授权的目录请求列出候选模型，网关返回重定向时不转发密钥。 */
export async function discoverModels(baseUrl, apiKey) {
  const url = normalizeModelGateway(baseUrl);
  const key = normalizeModelApiKey(apiKey);
  if (!url || !key) throw new ModelGatewayError('请填写 API URL 和 API Key。');
  const signal = AbortSignal.timeout(discoveryTimeoutMs);
  let catalog;
  try {
    const response = await fetch(`${url}/models`, {
      headers: { accept: 'application/json', authorization: `Bearer ${key}` },
      redirect: 'manual',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        throw new ModelGatewayError(`模型网关拒绝请求（HTTP ${response.status}），请检查 API Key 和访问权限。`, 502);
      }
      throw new ModelGatewayError(`无法读取模型列表（HTTP ${response.status}），请检查 API URL 或尝试手动配置。`, 502);
    }
    catalog = await readCatalog(response);
  } catch (error) {
    if (error instanceof ModelGatewayError) throw error;
    if (signal.aborted) throw new ModelGatewayError('获取模型列表超时，请检查网关连接后重试。', 504);
    throw new ModelGatewayError('无法连接模型网关，请检查 API URL 和网络连接。', 502);
  }

  const models = new Map();
  for (const entry of catalog) {
    const id = entry?.id;
    if (typeof id !== 'string' || !id || id !== id.trim() || id.length > 120 || /[\x00-\x1f\x7f]/.test(id)) continue;
    // 避免将误出现在网关模型条目中的凭据当作模型名回传。
    if (id === key || (key.length >= 8 && id.includes(key))) continue;
    const modalities = entry.architecture?.input_modalities ?? entry.input_modalities;
    if (Array.isArray(modalities) && modalities.length && !modalities.includes('image')) continue;
    if (nonChatModel.test(modelName(id))) continue;
    // 部分网关会附上原始模型标识，可以用它识别本地别名的适配器。
    const canonicalFamily = typeof entry.canonical_slug === 'string' ? matchModelFamily(entry.canonical_slug) : null;
    models.set(id, { id, family: matchModelFamily(id) ?? canonicalFamily });
  }
  return {
    models: [...models.values()].sort((a, b) => Number(Boolean(b.family)) - Number(Boolean(a.family)) || a.id.localeCompare(b.id)),
    families: [...SUPPORTED_MODEL_FAMILIES],
  };
}

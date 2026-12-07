// 工作台模型凭据：使用本机主密钥加密 PostgreSQL 中的 API key。
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const keyPath = fileURLToPath(new URL('../.workbench-model-key', import.meta.url));
let encryptionKey;

/** 首次写入凭据时生成本机主密钥；原子发布文件，避免并发启动读到不完整的密钥。 */
async function loadEncryptionKey(create) {
  try {
    const key = await readFile(keyPath);
    if (key.length === 32) return key;
    throw new Error('invalid key');
  } catch (error) {
    if (error.code !== 'ENOENT' || !create) throw new Error('无法读取工作台的模型凭据主密钥。');
  }
  const temporary = await mkdtemp(`${keyPath}-`);
  try {
    const candidate = `${temporary}/key`;
    await writeFile(candidate, randomBytes(32), { mode: 0o600 });
    await link(candidate, keyPath).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
    return await loadEncryptionKey(false);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/** 缓存成功加载的主密钥；解密时始终读取已有主密钥，防止主密钥丢失后静默生成替代值。 */
async function getEncryptionKey(create) {
  return encryptionKey ??= await loadEncryptionKey(create);
}

/** 每次写入使用独立随机 IV，密文同时携带 GCM 完整性校验标签。 */
export async function encryptModelApiKey(apiKey) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await getEncryptionKey(true), iv);
  const encrypted = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

/** 只在模型发现或执行时解密；错误消息不包含凭据及密文。 */
export async function decryptModelApiKey(value) {
  if (!value) return '';
  const key = await getEncryptionKey(false);
  try {
    const bytes = Buffer.from(value, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('无法解密已保存的模型 API Key，请在运行设置中重新填写。');
  }
}

import crypto from 'node:crypto';
import path from 'node:path';

/**
 * 生成每个 DevServer 实例独有的高熵 CSRF Session Token。
 */
export function createSessionToken() {
  return crypto.randomBytes(24).toString('hex');
}

/**
 * 判断请求来源是否为本机环回地址（127.0.0.1 / ::1 / ::ffff:127.0.0.1）。
 * 用于确保局域网手机可以预览小程序，但绝对无法调用本机磁盘浏览、项目切换或静态构建接口。
 * @param {import('node:http').IncomingMessage} req
 */
export function isLoopbackRequest(req) {
  const addr = String(req?.socket?.remoteAddress || '');
  return (
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1' ||
    addr === 'localhost'
  );
}

/**
 * 校验 Origin / Referer 同源性（防御跨站 CSRF 与 DNS Rebinding）。
 * @param {import('node:http').IncomingMessage} req
 */
export function isSameOriginAllowed(req) {
  const host = String(req?.headers?.host || '').toLowerCase();
  const origin = req?.headers?.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === host;
  } catch (_) {
    return false;
  }
}

/**
 * 敏感凭证文件名黑名单：禁止通过源码预览 API 读取密钥/环境变量/证书文件。
 */
const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'credentials',
  'secrets.json',
]);

const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.pfx', '.p12', '.jks', '.keystore']);

/**
 * 内置代码编辑器允许写入/新建的安全文本文件扩展名白名单。
 * 严格禁止写入可执行脚本（.bat/.ps1/.exe/.sh）及敏感凭证文件。
 */
const EDITABLE_EXTENSIONS = new Set([
  '.wxml',
  '.wxss',
  '.js',
  '.json',
  '.wxs',
  '.css',
  '.md',
  '.txt',
]);

/**
 * 检查目标文件是否允许通过内置编辑器写入或新建。
 * @param {string} relPath
 */
export function isEditableFile(relPath) {
  if (!relPath || isSensitiveFile(relPath)) return false;
  const ext = path.extname(String(relPath)).toLowerCase();
  return EDITABLE_EXTENSIONS.has(ext);
}

/**
 * 检查目标文件是否属于敏感凭证文件。
 * @param {string} relPath
 */
export function isSensitiveFile(relPath) {
  const base = path.basename(String(relPath || '')).toLowerCase();
  const ext = path.extname(base).toLowerCase();
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  if (SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * SSRF 防护：拦截云元数据地址及危险链路本地目标，避免代理接口被滥用探测敏感内网元数据。
 * @param {URL} targetUrl
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function checkProxyTargetSafety(targetUrl) {
  if (!targetUrl || (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:')) {
    return { allowed: false, reason: '仅支持 http/https 协议代理' };
  }

  const host = targetUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  // 禁止访问常见云厂商元数据服务与链路本地保留段
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === '100.100.100.200' ||
    host.startsWith('169.254.') ||
    host === '0.0.0.0' ||
    host === '::'
  ) {
    return { allowed: false, reason: `安全策略已拦截受保护目标主机: ${host}` };
  }

  return { allowed: true };
}

/**
 * 标准 HTTP 安全响应头（防 MIME 嗅探、防外部站点 iframe 点击劫持、隐藏 Referer）。
 */
export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
};

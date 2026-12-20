import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEVICES_PATH = path.join(__dirname, 'runtime', 'devices.json');

/**
 * 精确校准的 32 款内置设备规格库（与浏览器工作台共用唯一 JSON 数据源）。
 */
export const BUILTIN_DEVICES = JSON.parse(fs.readFileSync(DEVICES_PATH, 'utf-8'));

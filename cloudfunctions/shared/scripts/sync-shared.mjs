/**
 * 共享库同步脚本：将 cloudfunctions/shared/*.ts 复制到各云函数 lib/。
 * 微信云函数按目录独立打包，禁止跨目录相对引用 ../shared，故每个云函数须自带副本。
 * 用法：node cloudfunctions/shared/scripts/sync-shared.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const sharedDir = path.resolve(scriptDir, '..');
const cloudfunctionsDir = path.resolve(sharedDir, '..');

const sourceFiles = fs.readdirSync(sharedDir)
  .filter(name => name.endsWith('.ts') && fs.statSync(path.join(sharedDir, name)).isFile())
  .sort();

if (sourceFiles.length === 0) {
  throw new Error('未找到共享库源文件：' + sharedDir);
}

const targets = fs.readdirSync(cloudfunctionsDir, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && entry.name !== 'shared')
  .map(entry => path.join(cloudfunctionsDir, entry.name))
  .filter(dir => fs.existsSync(path.join(dir, 'index.ts')))
  .sort();

for (const dir of targets) {
  const libDir = path.join(dir, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  for (const name of sourceFiles) {
    const from = path.join(sharedDir, name);
    const to = path.join(libDir, name);
    fs.copyFileSync(from, to);
    if (!fs.readFileSync(from).equals(fs.readFileSync(to))) {
      throw new Error('共享库同步校验失败：' + to);
    }
  }
  console.log(`已同步 ${path.basename(dir)}/lib：${sourceFiles.join(', ')}`);
}

console.log(`共享库同步完成，共 ${targets.length} 个云函数、${sourceFiles.length} 个文件。`);

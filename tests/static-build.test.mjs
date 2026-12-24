import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const distStaticDir = resolve(process.cwd(), "dist-static");
const assetsDir = resolve(distStaticDir, "assets");

test("纯静态构建产物（dist-static）结构与资源完整", () => {
  const indexPath = resolve(distStaticDir, "index.html");
  assert.ok(existsSync(indexPath), "dist-static/index.html 不存在，请先运行 npm run build:static");

  const html = readFileSync(indexPath, "utf8");
  assert.match(html, /<title>兆瓦闪充站运营模拟器<\/title>/);
  assert.match(html, /<div id="root"><\/div>/);

  const assetRefs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(assetRefs.length >= 2, "index.html 应至少引用打包后的 JS 与 CSS 资源");

  for (const ref of assetRefs) {
    const filePath = resolve(distStaticDir, ref.slice(1));
    assert.ok(existsSync(filePath), `HTML 引用的静态资源不存在: ${ref}`);
    assert.ok(statSync(filePath).size > 0, `静态资源为空: ${ref}`);
  }

  assert.ok(existsSync(assetsDir), "dist-static/assets 目录不存在");
  const assetFiles = readdirSync(assetsDir);
  const workerBundle = assetFiles.find((name) => /^analysis\.worker-.*\.js$/.test(name));
  assert.ok(workerBundle, "缺少离线分析 Web Worker 打包产物 (analysis.worker-*.js)");
  assert.ok(statSync(resolve(assetsDir, workerBundle)).size > 0, "Web Worker 产物为空");

  for (const publicAsset of ["favicon.svg", "og.png"]) {
    const publicPath = resolve(distStaticDir, publicAsset);
    assert.ok(existsSync(publicPath), `缺少 public 静态资源: ${publicAsset}`);
    assert.ok(statSync(publicPath).size > 0, `public 静态资源为空: ${publicAsset}`);
  }
});

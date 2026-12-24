import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const distStaticDir = resolve(process.cwd(), "dist-static");
const assetsDir = resolve(distStaticDir, "assets");

function normalizeBasePath(rawBase) {
  const trimmed = rawBase?.trim();
  if (!trimmed || trimmed === "." || trimmed === "./") {
    return "./";
  }
  if (trimmed === "/") {
    return "/";
  }
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeadingSlash.endsWith("/") ? withLeadingSlash : `${withLeadingSlash}/`;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("纯静态构建产物（dist-static）结构、路径与资源完整", () => {
  const expectedBase = normalizeBasePath(process.env.STATIC_BASE);
  const indexPath = resolve(distStaticDir, "index.html");
  assert.ok(existsSync(indexPath), "dist-static/index.html 不存在，请先运行 npm run build:static");

  const html = readFileSync(indexPath, "utf8");
  assert.match(html, /<title>兆瓦闪充站运营模拟器<\/title>/);
  assert.match(html, /<div id="root"><\/div>/);

  const basePattern = escapeRegExp(expectedBase);
  const assetRegex = new RegExp(`(?:src|href)="(${basePattern}assets/[^"]+)"`, "g");
  const assetRefs = [...html.matchAll(assetRegex)].map((m) => m[1]);
  assert.ok(
    assetRefs.length >= 2,
    `index.html 应至少引用 2 个以 ${expectedBase}assets/ 开头的打包 JS/CSS 资源`,
  );

  for (const ref of assetRefs) {
    const relativePath = ref.slice(expectedBase.length);
    const filePath = resolve(distStaticDir, relativePath);
    assert.ok(existsSync(filePath), `HTML 引用的静态资源不存在: ${ref}`);
    assert.ok(statSync(filePath).size > 0, `静态资源为空: ${ref}`);
  }

  for (const publicAsset of ["favicon.svg", "og.png"]) {
    const expectedRef = `${expectedBase}${publicAsset}`;
    assert.ok(
      html.includes(`"${expectedRef}"`),
      `index.html 应使用当前 base 路径引用 ${expectedRef}`,
    );
    const publicPath = resolve(distStaticDir, publicAsset);
    assert.ok(existsSync(publicPath), `缺少 public 静态资源: ${publicAsset}`);
    assert.ok(statSync(publicPath).size > 0, `public 静态资源为空: ${publicAsset}`);
  }

  assert.ok(existsSync(assetsDir), "dist-static/assets 目录不存在");
  const assetFiles = readdirSync(assetsDir);
  const workerBundle = assetFiles.find((name) => /^analysis\.worker-.*\.js$/.test(name));
  assert.ok(workerBundle, "缺少离线分析 Web Worker 打包产物 (analysis.worker-*.js)");
  assert.ok(statSync(resolve(assetsDir, workerBundle)).size > 0, "Web Worker 产物为空");

  const mainJsBundle = assetFiles.find((name) => /^index-.*\.js$/.test(name));
  assert.ok(mainJsBundle, "缺少主入口 JS 产物 (index-*.js)");
  const mainJsContent = readFileSync(resolve(assetsDir, mainJsBundle), "utf8");
  assert.ok(mainJsContent.includes(workerBundle), "主入口 JS 未引用离线分析 Web Worker 产物");

  if (expectedBase !== "/") {
    assert.ok(
      !mainJsContent.includes(`"/assets/${workerBundle}"`) &&
        !mainJsContent.includes(`'/assets/${workerBundle}'`) &&
        !mainJsContent.includes(`\`/assets/${workerBundle}\``),
      `非根路径构建 (${expectedBase}) 不应硬编码 /assets/${workerBundle}`,
    );
  }
});

#!/usr/bin/env node
/**
 * 用真浏览器驱动 DSH Web（headless Chromium in Docker）。
 *
 * 为什么要有这个：DSH 的 UI 问题在 API 层看不出来（例如目录选择器从 home 起步、
 * home 是空的），只有真点一遍才知道。这个脚本跑在容器里，不依赖宿主机的浏览器。
 *
 * 前提：
 *   docker build -f Dockerfile.browser -t astronexus/browser:dev .   # 见 README
 *
 * 用法：
 *   BYPASS=<调试旁路口令> docker run --rm -u 0 --entrypoint node \
 *     --add-host dsh.example.com:<后端 IP> --add-host auth.example.com:<后端 IP> \
 *     -v $PWD:/pw -v ~/.cache/ms-playwright:/browsers \
 *     -e PLAYWRIGHT_BROWSERS_PATH=/browsers -e BYPASS \
 *     astronexus/browser:dev /pw/ui-probe.mjs <场景>
 *
 * 场景：open（打开页面并报告）、add-workspace（走完新建工作区）
 */
import { chromium } from "playwright";

const BASE = process.env.BASE_URL ?? "https://dsh.rosefinch.duckdns.org:10000/";
const scenario = process.argv[2] ?? "open";

const browser = await chromium.launch({
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--ignore-certificate-errors"],
});
const ctx = await browser.newContext({
  extraHTTPHeaders: { "x-debug-bypass": process.env.BYPASS ?? "" },
  ignoreHTTPSErrors: true,
  viewport: { width: 1440, height: 900 },
});
const page = await ctx.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
page.on("pageerror", (e) => errors.push(String(e).split("\n")[0].slice(0, 200)));

await page.goto(BASE, { waitUntil: "commit", timeout: 30000 });

if (scenario === "add-workspace") {
  await page.waitForSelector('button[aria-label="添加工作区"], button[aria-label="Add workspace"]', { timeout: 90000 });
  await page.click('button[aria-label="添加工作区"], button[aria-label="Add workspace"]');
  await page.waitForTimeout(2500);
  // 目录选择器从 home 起步；镜像里放了一个指向 /workspace 的软链
  await page.evaluate(() =>
    [...document.querySelectorAll("*")].filter((e) => !e.children.length && e.textContent?.trim() === "workspaces")[0]?.click());
  await page.waitForTimeout(2500);
  await page.click("text=New folder");
  await page.waitForTimeout(1200);
  const name = "probe-" + Date.now().toString(36).slice(-4);
  const input = (await page.$('input[placeholder="Untitled folder"]')) ?? (await page.$("input[type=text]"));
  await input.fill(name);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2000);
  await page.click('button:has-text("Open")');
  await page.waitForTimeout(5000);
  console.log("期望侧栏出现:", name);
}

console.log((await page.evaluate(() => (document.body.innerText || "").slice(0, 400))));
console.log("错误:", errors.length ? errors.slice(0, 10).join("\n") : "(无)");
await browser.close();

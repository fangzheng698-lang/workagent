import { launchApp } from "./e2e-harness.mjs";
let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails += 1;
};
const app = await launchApp({ tag: "sched" });
try {
  if (!app.ready) { console.log("⏭️ 未就绪"); process.exit(2); }
  const page = app.page;
  const nav = await page.evaluate(() => {
    const el = document.querySelector('[data-nav="schedules"]');
    return el ? { text: el.textContent.trim(), beforeSettings: Boolean(el.nextElementSibling?.matches('[data-nav="settings"]')) } : null;
  });
  check("导航有定时任务且在设置上面", Boolean(nav) && nav.beforeSettings, nav?.text);
  await page.locator('[data-nav="schedules"]').click();
  const opened = await page.waitForSelector('[data-page="schedules"]', { timeout: 6000 }).then(() => true).catch(() => false);
  check("点开是独立定时任务页", opened);
  const hasList = await page.evaluate(() => Boolean(document.querySelector('[data-page="schedules"] .sched-grid, [data-page="schedules"] .sched-empty')));
  check("页内有任务卡片区", hasList);
  /*
   * 设置是独立窗口。点侧栏不会在主窗口里换页，
   * 所以主窗口不该出现设置页，定时任务页也不会被设置标签挤掉。
   */
  await page.locator('[data-nav="settings"]').click();
  await page.waitForTimeout(800);
  const mainStillChat = await page.evaluate(() => !document.querySelector('[data-page="settings"]'));
  check("点设置不换掉主窗口", mainStillChat);
  const settingsPage = app.windows().find((w) => w !== page) ?? null;
  const tabs = settingsPage
    ? await settingsPage.evaluate(() => [...document.querySelectorAll(".settings-menu button")].map((b) => b.textContent.trim())).catch(() => [])
    : [];
  check("设置开在独立窗口且不再有定时任务标签", Boolean(settingsPage) && !tabs.includes("定时任务"), tabs.join("/"));
} finally {
  await app.close();
}
process.exit(fails ? 1 : 0);

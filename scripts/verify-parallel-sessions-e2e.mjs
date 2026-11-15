/**
 * 真窗口：两条会话同时跑真实模型，互不因对方忙被拒，回复不串。
 *
 * 凭据只走环境变量，不写进本文件：
 *   CEREBRO_E2E_GATEWAY_BASE_URL / _API_KEY / _MODEL
 * harness 会把它们写进本次临时 userData，测完随目录删掉。
 *
 * 通过标准：
 *   · A 的 prompt 已经发出（还没回来）时，B 仍能 start 并 prompt
 *   · 两边都不回「另一条会话还在执行」/「Pi Runtime 未启动」
 *   · 历史里 A 只有 ALPHA，B 只有 BETA
 *   · 整个应用仍是一个共享宿主。启动时已有引导会话，
 *     所以计数不是从 1 起；建 B 只加 1，不会再 fork 一个 Node
 *
 * 重型门禁，必须单独跑，不能和别的 Electron 门禁并行。
 */
import { launchApp } from "./e2e-harness.mjs";

const TOKEN_A = "ALPHA";
const TOKEN_B = "BETA";
const PROMPT_A = `Reply with exactly one word: ${TOKEN_A}. No punctuation, no other words.`;
const PROMPT_B = `Reply with exactly one word: ${TOKEN_B}. No punctuation, no other words.`;
const WAIT_MS = 90_000;

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails += 1;
};

if (!process.env.CEREBRO_E2E_GATEWAY_BASE_URL || !process.env.CEREBRO_E2E_GATEWAY_API_KEY || !process.env.CEREBRO_E2E_GATEWAY_MODEL) {
  console.log("❌ 缺少网关环境变量，不能把无模型跑法算成并行成功");
  process.exit(1);
}

const app = await launchApp({
  tag: "parallel",
  env: { CEREBRO_E2E: "1", CEREBRO_AUTO_ACCOUNT: "1" },
  readyTimeoutMs: 90_000,
});

const assistantText = (history) =>
  (history || [])
    .filter((m) => m?.kind === "assistant")
    .map((m) => String(m.text || ""))
    .join("\n");

try {
  const page = app.page;
  {
    const skip = page.getByRole("button", { name: "稍后配置，先用本地能力" });
    await skip.waitFor({ timeout: 8_000 }).catch(() => null);
    if (await skip.count()) await skip.click();
    const up = await page.waitForFunction(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      return Boolean(snap?.ready || snap?.runtimeReady);
    }, null, { timeout: 90_000 }).then(() => true).catch(() => false);
    if (!up) {
      const diag = await page.evaluate(async () => {
        const s = await window.cerebro?.snapshot?.().catch((e) => ({ error: String(e) }));
        const list = await window.cerebro?.conversations?.().catch((e) => [{ error: String(e) }]);
        return {
          url: location.href,
          text: document.body?.innerText?.slice(0, 500) || "",
          snap: s,
          list,
        };
      }).catch((e) => ({ error: String(e) }));
      console.log("❌ 模型运行时没就绪，不能把这次算成跳过");
      console.log(JSON.stringify(diag, null, 2));
      process.exit(1);
    }
  }

  const booted = await page.evaluate(async () => {
    const id = `task-a-${Date.now()}`;
    const started = await window.cerebro.start({ conversationId: id });
    const think = await window.cerebro.setThinkingLevel("off").catch((e) => ({ ok: false, error: String(e) }));
    const list = await window.cerebro.conversations().catch(() => []);
    const active = (list || []).find((c) => c.active)?.id || "";
    return { id, started, think, active };
  });
  const convA = booted.active || (booted.started?.ok ? booted.id : "");
  check("会话 A 的运行时已起来", booted.started?.ok === true && Boolean(convA), booted.started?.error || convA);
  check("思考档已关掉（加速，不挡发送）", booted.think?.ok === true, booted.think?.error || booted.think?.level || "");
  if (!convA) process.exit(1);

  const before = await page.evaluate(() => window.cerebro.e2eHostCount());
  check(
    "A 起来后仍是一个共享宿主，不是一条会话一个 Node",
    before?.ok === true && before.shared === true && before.sessions >= 1,
    JSON.stringify(before),
  );

  const sentA = page.evaluate((text) => window.cerebro.prompt(text), PROMPT_A);
  const aAccepted = await page.waitForFunction(async (id) => {
    const list = await window.cerebro.conversations().catch(() => []);
    const row = (list || []).find((c) => c.id === id);
    return row?.activity === "running";
  }, convA, { timeout: 20_000 }).then(() => true).catch(() => false);
  check("A 的真实请求已进入执行，再切 B", aAccepted, aAccepted ? "running" : "20s 内没看到 A 的蓝点");

  const started = await page.evaluate(async () => {
    const id = `task-parallel-${Date.now()}`;
    const r = await window.cerebro.start({ conversationId: id });
    const think = await window.cerebro.setThinkingLevel("off").catch((e) => ({ ok: false, error: String(e) }));
    const list = await window.cerebro.conversations().catch(() => []);
    const active = (list || []).find((c) => c.active)?.id || "";
    return { id, r, think, active };
  });
  const convB = started.active || (started.r?.ok ? started.id : "");
  check(
    "A 正在执行时仍能建出 B",
    started.r?.ok === true && started.r?.viewedOnly !== true && Boolean(convB) && convB !== convA,
    JSON.stringify({ ok: started.r?.ok, viewedOnly: started.r?.viewedOnly, error: started.r?.error, active: started.active, id: started.id }),
  );

  const after = await page.evaluate(() => window.cerebro.e2eHostCount());
  check(
    "切到 B 仍是同一个宿主，只多一个会话对象",
    after?.ok === true && after.shared === true && after.sessions === (before?.sessions ?? 0) + 1,
    JSON.stringify({ before, after }),
  );

  const sentB = convB
    ? page.evaluate((text) => window.cerebro.prompt(text), PROMPT_B)
    : Promise.resolve({ ok: false, error: "B 没建出来" });

  const [resA, resB] = await Promise.all([
    sentA.catch((e) => ({ ok: false, error: String(e) })),
    sentB.catch((e) => ({ ok: false, error: String(e) })),
  ]);
  const blocked = (res) => /另一条会话|Pi Runtime 未启动/.test(String(res?.error || ""));
  check("A 的发送不被并行门禁拦住，并且模型回了", resA?.ok === true && !blocked(resA), resA?.ok ? "ok" : (resA?.error || JSON.stringify(resA)));
  check("B 的发送不被并行门禁拦住，并且模型回了", resB?.ok === true && !blocked(resB), resB?.ok ? "ok" : (resB?.error || JSON.stringify(resB)));

  const readPair = async () => page.evaluate(async (ids) => {
    const hist = async (id) => window.cerebro.history({ conversationId: id }).catch((e) => [{ kind: "notice", text: String(e) }]);
    return { a: await hist(ids.a), b: await hist(ids.b) };
  }, { a: convA, b: convB });

  let texts = { a: "", b: "" };
  const deadline = Date.now() + (resA?.ok && resB?.ok ? 5_000 : WAIT_MS);
  while (Date.now() < deadline) {
    const pair = await readPair();
    texts = { a: assistantText(pair.a), b: assistantText(pair.b) };
    if (texts.a.includes(TOKEN_A) && texts.b.includes(TOKEN_B)) break;
    if (resA?.ok && resB?.ok) break;
    await page.waitForTimeout(1_000);
  }

  check(
    "A 的历史里是自己的词，没有 B 的词",
    texts.a.includes(TOKEN_A) && !texts.a.includes(TOKEN_B),
    texts.a.slice(0, 180) || "(空)",
  );
  check(
    "B 的历史里是自己的词，没有 A 的词",
    texts.b.includes(TOKEN_B) && !texts.b.includes(TOKEN_A),
    texts.b.slice(0, 180) || "(空)",
  );

  const still = await page.evaluate(async (ids) => {
    const list = await window.cerebro.conversations();
    const hosts = await window.cerebro.e2eHostCount();
    return {
      a: (list || []).find((c) => c.id === ids.a) || null,
      b: (list || []).find((c) => c.id === ids.b) || null,
      hosts,
    };
  }, { a: convA, b: convB });
  check("两条会话都还在列表里，没有互相拆掉", Boolean(still.a) && Boolean(still.b), `${still.a?.id || "A missing"} / ${still.b?.id || "B missing"}`);
  check(
    "跑完仍是一个共享宿主，没有为 B 再 fork",
    still.hosts?.ok === true && still.hosts.shared === true && still.hosts.sessions === after.sessions,
    JSON.stringify(still.hosts),
  );
} finally {
  await app.close().catch(() => {});
}

process.exit(fails === 0 ? 0 : 1);

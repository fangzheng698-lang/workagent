/**
 * 极简 OpenAI 兼容 mock 网关 —— 只为跑通「压缩 → 重读注入」这条链路。
 *
 * ## 为什么需要它（本机现实约束）
 *
 * 真实网关对**压缩摘要请求**一律 502 / 400001（实测，见 commit d1e28b0）。
 * 于是"压缩成功后会不会重读"这件事在真实网关上根本走不到 —— 摘要就失败了。
 *
 * ## 它做什么 / 不做什么
 *
 * 做：回一个固定结构的摘要文本（带 ## Goal / ## Progress 等栏位），
 *     让 SDK 认为压缩成功，从而触发 session_compact / compaction_end，
 *     接着重读逻辑才会执行。
 * 不做：不改任何业务逻辑，不伪造文件内容（重读的是磁盘上真实文件）。
 *
 * ## 安全性
 *
 * 只绑 127.0.0.1，端口由调用方指定（默认 0 = 随机）。不写入任何文件。
 * 进程随脚本退出而关闭 —— 仅用于测试。
 */
import * as http from "node:http";

export function startMockGateway(opts = {}) {
  /**
   * 两个固定响应：
   * - 摘要响应：压缩时用（SDK 拿它当摘要正文）
   * - 工具调用响应：普通对话时用，让模型"真的去 read 文件" ——
   *   否则 readFiles 为空，重读逻辑没有候选可筛，门禁测不到东西。
   */
  const summaryText =
    opts.summary ??
    [
      "## Goal",
      "验证压缩后重读链路（mock 摘要）。",
      "",
      "## Constraints & Preferences",
      "- (none)",
      "",
      "## Progress",
      "### Done",
      "- [x] mock 摘要已生成",
      "### In Progress",
      "- [ ] 重读验证",
      "### Blocked",
      "- (none)",
      "",
      "## Key Decisions",
      "- **用 mock 网关**：真实网关拒摘要请求（502/400001）",
      "",
      "## Next Steps",
      "1. 检查重读结果",
      "",
      "## Critical Context",
      "- 验收标准：e2e_coding_baseline.py 连续两次 3/3",
    ].join("\n");

  /** 记录收到的请求，便于门禁断言「确实是摘要请求」。 */
  const received = [];
  /** 每次工具调用后已发过几次；用来决定是否还要继续调工具。 */
  let toolRoundsLeft = opts.toolRounds ?? 2;
  /** 从用户消息里抠出的文件路径（门禁把路径写进 prompt）。 */
  let pendingPaths = [];
  /** 已调用过的路径，避免无限循环。 */
  const calledPaths = new Set();
  /**
   * 上一轮的 user 消息指纹。
   *
   * 一个 agent turn 里 SDK 会发很多次请求（每次工具结果回来一次），
   * 它们的最后一条 user 消息是**同一条**。只有它变了才说明用户发了新指令，
   * 这时才重置工具轮次预算 —— 否则预算全被第一轮吃掉，后续轮次没有
   * 任何工具输出，测出来的"上下文不增长"是假的。
   */
  let lastUserSig = null;

  /** 判断这次是不是压缩摘要请求：看是否含 SDK 的摘要提示词特征。 */
  const isSummaryRequest = (text) =>
    text.includes("structured context checkpoint summary") ||
    text.includes("Additional focus:") ||
    text.includes("<previous-summary>") ||
    /**
     * SDK 有第二种摘要：**Turn prefix**（`TURN_PREFIX_SUMMARIZATION_PROMPT`，
     * compaction.js —— "The messages above are earlier context"）。它不认
     * 上面的关键词时会被当普通对话，mock 回 tool_call(read)，SDK 检测到
     * "摘要响应带 toolCall" 直接抛错，压缩失败 → 重读链路整个走不到。
     * （实测 verify-compaction-recall 因此 4 项红。）
     */
    text.includes("The messages above are earlier context") ||
    text.includes("Original Request") && text.includes("Progress So Far");

  /** 门禁排障用：摘要判据命中了哪个关键词（正常为 null）。 */
  const summaryReason = (text) =>
    text.includes("structured context checkpoint summary") ? "checkpoint-summary"
    : text.includes("Additional focus:") ? "additional-focus"
    : text.includes("<previous-summary>") ? "previous-summary"
    : text.includes("The messages above are earlier context") ? "turn-prefix"
    : (text.includes("Original Request") && text.includes("Progress So Far")) ? "original-request"
    : null;
  if (!globalThis.__lastSummaryReason) globalThis.__lastSummaryReason = { value: null };

  /**
   * 造一个 tool_call 响应。
   *
   * 关键：必须是 OpenAI 兼容格式（tool_calls + function.arguments 为 JSON 串），
   * Pi 的 openai-completions 适配器才认。
   */
  const toolCallDelta = (id, name, args) => ({
    role: "assistant",
    content: null,
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let parsed = null;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        /* 非 JSON 请求不关心 */
      }
      const reqText = JSON.stringify(parsed ?? {});
      const summary = isSummaryRequest(reqText);

      /**
       * 计数只在**前缀**上做。
       *
       * 不清理时请求体会到几 MB，对整个字符串跑 `String.match` 会产生
       * 巨量临时对象（实测直接把 mock 进程打到 4GB 堆上限 OOM）。
       * 占位符和原文标记都出现在较早的消息里，取前 400KB 足够判断
       * "这一版请求有没有被裁"。
       */
      const probeText = reqText.length > 400_000 ? reqText.slice(0, 400_000) : reqText;
      received.push({
        url: req.url,
        streaming: parsed?.stream === true,
        bytes: reqText.length,
        truncatedProbe: reqText.length > 400_000,
        clearedMarkers: (probeText.match(/旧工具输出已清理/g) ?? []).length,
        bigLines: (probeText.match(/BIG-CONTENT-LINE/g) ?? []).length,
        messageCount: Array.isArray(parsed?.messages) ? parsed.messages.length : 0,
        /**
         * 这条请求是不是"摘要请求"。
         *
         * 门禁要证明「L1 不调模型」，最直接的证据就是**摘要请求数为 0**：
         * 数总请求数会被工具轮转的波动干扰（mock 每轮走几次工具不确定），
         * 而"有没有发生一次摘要"是确定的事实。
         */
        isSummary: summary,
        summaryReason: summary ? summaryReason(reqText) : null,
      });

      /**
       * 用**请求体自身的大小**回一个可信的 usage。
       *
       * ## 为什么必须回真实量级（实测踩过）
       *
       * 早期固定回 `prompt_tokens: 100`，结果 `contextBreakdown` 显示
       * 上下文只有 200 tok —— 而实际垫了 14 万字符。于是门禁的
       * "已越过 keepRecent" 断言失败，看起来像实现问题，其实是 mock 在撒谎。
       *
       * Pi 用 usage.input 累计上下文占用，所以这里按请求体字符数 /4 折算
       * （与 SDK 的 estimateTokens 同一口径），让统计接近真实。
       */
      /**
       * ## 用 messages 全文长度而不是整个请求体
       *
       * 请求体里包含 tools schema（约 20KB），若把它算进去，即使上下文
       * 只有几百 token，usage 也会显示上万 —— 那会让 SDK 的
       * `tokensBefore` 完全失真（实测：真实上下文 27k，却报 200 或 5 万）。
       *
       * `messages` 数组的序列化长度才对应"上下文占用"，与 SDK 的
       * `estimateTokens`（chars/4，只算 message）同一口径。
       */
      const messagesText = JSON.stringify(parsed?.messages ?? []);
      const promptChars = messagesText.length;
      const promptTokens = Math.max(50, Math.ceil(promptChars / 4));
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: 100,
        total_tokens: promptTokens + 100,
      };
      const wantsStream = parsed?.stream === true;
      const model = parsed?.model ?? "mock-model";

      /**
       * 从**最后一条 user 消息**里抠文件路径。
       *
       * ## 为什么不能扫全部 messages（实测踩过）
       *
       * 早期版本扫整个 messages 数组，结果把 SDK 摘要正文里自带的
       * `<read-files>` 路径（node_modules/.../README.md、/extensions.md）
       * 也抓了出来 —— 那些是摘要产物，不是用户要读的文件。于是门禁
       * 断言"小文件被选中"失败，而实际实现是对的。
       *
       * 只认最后一条 user 消息：那是本轮真实指令，也是门禁写路径的地方。
       */
      if (!summary) {
        const msgs = parsed?.messages ?? [];
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          if (msgs[i]?.role !== "user") continue;
          const c = typeof msgs[i].content === "string" ? msgs[i].content : JSON.stringify(msgs[i].content ?? "");
          if (c !== lastUserSig) {
            lastUserSig = c;
            toolRoundsLeft = opts.toolRounds ?? 2;
            calledPaths.clear();
          }
          /* 只取绝对路径，且必须以常见代码/文本后缀结尾，避免抓到正文里的词。 */
          for (const mm of c.matchAll(/(\/[^\s，。）"'`<>\]]+\.(?:md|txt|ts|tsx|py|json|js))\b/g)) {
            /* 跳过 SDK 摘要块里的路径（那是压缩产物，不该被"重读"）。 */
            if (c.includes("<read-files>") || c.includes("<modified-files>")) continue;
            if (!pendingPaths.includes(mm[1])) pendingPaths.push(mm[1]);
          }
          break; // 只看最后一条 user
        }
      }

      /**
       * 决定这一轮回什么：
       *   1. 摘要请求 → 摘要
       *   2. 还有没读过的路径 → tool_call（read）
       *   3. 否则 → 纯文本回复
       *
       * 为什么必须真的发 tool_call：SDK 的 readFiles 是从 assistant 消息里的
       * toolCall 块抽出来的（extractFileOpsFromMessage）。只回文本，等于
       * 历史里没有任何 read —— 重读候选为空，门禁什么都测不到。
       */
      const nextPath = opts.repeatReads
        ? pendingPaths[0]
        : pendingPaths.find((p) => !calledPaths.has(p));
      const wantTool = !summary && nextPath && toolRoundsLeft > 0;
      if (wantTool) {
        calledPaths.add(nextPath);
        toolRoundsLeft -= 1;
      }

      if (!wantsStream) {
        res.writeHead(200, { "content-type": "application/json" });
        const message = summary
          ? { role: "assistant", content: summaryText }
          : wantTool
            ? { role: "assistant", content: null, tool_calls: [{ id: `call_${Date.now()}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path: nextPath }) } }] }
            : { role: "assistant", content: "收到" };
        res.end(
          JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, message, finish_reason: summary || !wantTool ? "stop" : "tool_calls" }],
            usage,
          }),
        );
        return;
      }

      /* SSE 流式：这是 Pi 实际用的模式（streamFn）。 */
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const chunk = (delta, finish = null) => ({
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });

      if (wantTool) {
        send(chunk({ role: "assistant", content: null }));
        send(chunk(toolCallDelta(`call_${Date.now()}`, "read", { path: nextPath })));
        send(chunk({}, "tool_calls"));
        send({ id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [], usage });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const text = summary ? summaryText : "收到";
      send(chunk({ role: "assistant", content: "" }));
      /* 分片发送，避免被当成非流式响应。 */
      const step = 200;
      for (let i = 0; i < text.length; i += step) {
        send(chunk({ content: text.slice(i, i + step) }));
      }
      send(chunk({}, "stop"));
      send({ id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        received,
        /**
         * 已收到的请求数。
         *
         * 用来验证「某一层不额外调用模型」—— 比如 L1 轻量清理必须
         * 只做字符串替换，请求数应当只增加正常对话那一次。
         * 只能数 `received` 的长度，不能数它的内容（内容含 system prompt）。
         */
        requestCount: () => received.length,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

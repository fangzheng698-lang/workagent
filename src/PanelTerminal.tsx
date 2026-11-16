/**
 * 右侧栏终端。
 *
 * 工作目录是当前工作区。用户自己敲的命令只显示在这里，
 * 不进对话，也不走模型的审批卡。关掉标签时由调用方停进程。
 */
import { useEffect, useRef, useState } from "react";

export function PanelTerminal({ active }: { active: boolean }) {
  const [lines, setLines] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("正在启动终端…");
  const [cwd, setCwd] = useState("");
  const boxRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (!active) return;
    let stop = false;
    const off = window.cerebro?.onPanelTerminal?.((msg) => {
      if (stop) return;
      if (msg.kind === "exit") {
        setLines((prev) => [...prev, `\n[进程已退出 ${msg.code ?? ""}]\n`]);
        setNote("终端已退出。重新打开这一页会再起一个。");
        return;
      }
      if (msg.text) setLines((prev) => [...prev, msg.text!].slice(-400));
    });
    void window.cerebro?.panelTerminalStart?.().then((r) => {
      if (stop) return;
      if (!r?.ok) {
        setNote(r?.error || "终端启动失败");
        return;
      }
      setCwd(r.cwd || "");
      setNote("");
    });
    return () => {
      stop = true;
      off?.();
    };
  }, [active]);

  useEffect(() => {
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const send = () => {
    const text = draft;
    setDraft("");
    setLines((prev) => [...prev, `$ ${text}\n`]);
    void window.cerebro?.panelTerminalWrite?.(`${text}\n`);
  };

  return (
    <div className="panel-terminal">
      <div className="fv-path" title={cwd}>{cwd || "工作区终端"}</div>
      {note ? <p className="muted-text fv-msg">{note}</p> : null}
      <pre ref={boxRef} className="term-out">{lines.join("") || " "}</pre>
      <form
        className="term-form"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <input
          value={draft}
          placeholder="在工作区里执行，回车发送"
          onChange={(e) => setDraft(e.target.value)}
          aria-label="终端命令"
        />
      </form>
    </div>
  );
}

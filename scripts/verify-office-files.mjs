/**
 * 办公文档按普通文件处理。
 *
 * 防的是专用协议又长回来：节号、专用工具、禁止 bash 转换。
 * 这里不跑模型。验三件事：
 *   1. 运行时不再注册 read_office / office_edit 这一套
 *   2. docx 可以用 pandoc 转成文本，bash 不被办公层拦住
 *   3. 附件说明指向转换命令，不再指向专用工具
 */
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const retired = ["read_office", "office_edit", "pdf_page", "ocr_office", "office_recalc", "docx_pages"];
const runtime = fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8");
const runtimeCode = strip(runtime);
const resident = strip(fs.readFileSync(path.join(root, "electron/core/capability-install.ts"), "utf8"));
const settings = fs.readFileSync(path.join(root, "electron/core/settings-store.ts"), "utf8");
const policy = strip(fs.readFileSync(path.join(root, "electron/plugins/enterprise/tool-policy.ts"), "utf8"));

for (const name of retired) {
  const quoted = `"${name}"`;
  check(`allowlist 不再有 ${name}`, !runtimeCode.includes(quoted));
  check(`常驻名单不再有 ${name}`, !resident.includes(quoted));
  check(`注解不再有 ${name}`, !policy.includes(`${name}:`));
}
check("不再挂办公工具", !/buildOffice|buildPdfPage|buildDocxPages/.test(runtimeCode));
check("不再拦截 bash 转换", !runtime.includes("officeBypassReason"));
check("不再引用办公提取器", !runtime.includes("office-extract") && !runtime.includes("office-tool") && !runtime.includes("office-mutate"));
check("老配置会丢掉专用工具名", settings.includes("RETIRED_OFFICE_TOOLS"));
check("预设不再补专用工具", !/const OFFICE_TOOLS/.test(settings) && !/const OFFICE_READ_TOOLS/.test(settings));

const tmp = path.join(os.tmpdir(), `verify-office-files-${Date.now()}`);
fs.mkdirSync(tmp, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: ["src/attachment-note.ts"],
  bundle: true,
  format: "esm",
  outfile: path.join(tmp, "note.mjs"),
  logLevel: "silent",
});
const note = await import(`file://${path.join(tmp, "note.mjs")}?t=${Date.now()}`);

const docx = path.join(tmp, "need.docx");
execFileSync("pandoc", ["-o", docx], {
  input: ["# 服务需求", "", "甲方采购互联网区安全检测。", "", "## 考核", "", "服务费 30% 与考核结果绑定。"].join("\n"),
});
const text = execFileSync("pandoc", ["-t", "markdown", docx], { encoding: "utf8" });
check("docx 一次转成文本", text.includes("服务需求") && text.includes("考核") && text.includes("30%"));
check("转换结果没有节号协议", !/\bs\d{2}\b/.test(text));

const docxNote = note.attachmentNote(docx);
check("docx 说明指向 pandoc", docxNote.includes("pandoc") && !docxNote.includes("read_office"));
check("pdf 说明指向抽文本", note.attachmentNote("/tmp/a.pdf").includes("pdftotext") && !note.attachmentNote("/tmp/a.pdf").includes("read_office"));
check("xlsx 说明指向读表", note.attachmentNote("/tmp/a.xlsx").includes("python") && !note.attachmentNote("/tmp/a.xlsx").includes("read_office"));
check("普通 txt 不误标", note.attachmentNote("/tmp/a.txt") === "");
check("markdown 不当成专用文档", note.attachmentNote("/tmp/a.md") === "");
check("说明不再禁止自己转换", !docxNote.includes("不要自己") && !docxNote.includes("不要用 bash"));

fs.rmSync(tmp, { recursive: true, force: true });

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n办公文档按普通文件处理");
assert.equal(fails, 0);

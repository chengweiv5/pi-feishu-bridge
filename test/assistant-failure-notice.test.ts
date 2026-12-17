import test from "node:test";
import assert from "node:assert/strict";
import {
  composeTurnAnswer,
  extractLastAssistantFailure,
  failureNoticeForTurn,
  formatErrorNotice,
} from "../src/adapters/pi/PiConversationRuntime.ts";

const session = (messages: unknown[]) => ({ messages }) as any;

const errored = (errorMessage?: unknown) => ({
  role: "assistant",
  stopReason: "error",
  content: [],
  ...(errorMessage === undefined ? {} : { errorMessage }),
});

const answered = (text: string) => ({
  role: "assistant",
  stopReason: "stop",
  content: [{ type: "text", text }],
});

test("returns undefined when the last assistant turn finished normally", () => {
  assert.equal(
    extractLastAssistantFailure(session([{ role: "user", content: "hi" }, answered("done")])),
    undefined,
  );
});

test("returns the errorMessage when the last assistant turn errored out", () => {
  const notice = extractLastAssistantFailure(
    session([
      { role: "user", content: "hi" },
      errored(
        "Cannot find module '/home/u/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/openai-responses-AVMLOXIQ.js'",
      ),
    ]),
  )!;
  assert.match(notice, /Cannot find module/);
  assert.match(notice, /openai-responses-AVMLOXIQ\.js/);
  // 绝对路径降级成文件名，目录结构不进群聊
  assert.doesNotMatch(notice, /\/home\/u/);
  assert.doesNotMatch(notice, /install\/releases/);
});

test("falls back to a generic notice when the error carries no message", () => {
  assert.equal(extractLastAssistantFailure(session([errored()])), "模型调用失败（未返回错误详情）");
});

test("treats a whitespace-only or non-string errorMessage as missing", () => {
  assert.equal(extractLastAssistantFailure(session([errored("   \n\t ")])), "模型调用失败（未返回错误详情）");
  assert.equal(extractLastAssistantFailure(session([errored({ nested: "boom" })])), "模型调用失败（未返回错误详情）");
});

test("caps very long error messages so they stay readable in a Feishu card", () => {
  const notice = extractLastAssistantFailure(session([errored("x".repeat(2000))]))!;
  assert.equal(notice.length, 500 + "…（已截断）".length);
  assert.match(notice, /已截断/);
});

test("truncation never splits a surrogate pair", () => {
  // UTF-16 切片会在索引 500 处把 😀 劈成孤立代理项；按码点切则完整保留
  const notice = extractLastAssistantFailure(session([errored("a".repeat(499) + "😀" + "b".repeat(10))]))!;
  assert.equal(notice, `${"a".repeat(499)}😀…（已截断）`);
  assert.equal(notice.isWellFormed(), true);
});

test("ignores tool results and keeps looking for the last assistant message", () => {
  assert.equal(
    extractLastAssistantFailure(session([errored("boom"), { role: "toolResult", content: "ignored" }])),
    "boom",
  );
});

test("keeps only the first lines of a multi-line error", () => {
  const notice = formatErrorNotice("Error: upstream 500\n  at handler (x)\n  at third (y)");
  assert.equal(notice.includes("\n"), false);
  assert.match(notice, /upstream 500/);
  assert.doesNotMatch(notice, /at third/);
});

test("redacts credentials before they reach the chat", () => {
  const notice = formatErrorNotice(
    [
      "401 Unauthorized: invalid api key sk-proj-abcdefgh12345678",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload",
      "slack xoxb-1234567890-abcdefgh; ?key=supersecretvalue&token=anothersecret",
    ].join("\n"),
  );
  assert.doesNotMatch(notice, /sk-proj-abcdefgh12345678/);
  assert.doesNotMatch(notice, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
  assert.doesNotMatch(notice, /xoxb-1234567890/);
  assert.doesNotMatch(notice, /supersecretvalue/);
  assert.doesNotMatch(notice, /anothersecret/);
});

test("does not report a stale error from a previous turn", () => {
  const messages = [
    { role: "user", content: "first" },
    errored("previous turn blew up"),
    // 本轮只追加了一条 user 消息（例如转发命令 / 提前返回），没有 assistant 消息
    { role: "user", content: "second" },
  ];
  assert.deepEqual(failureNoticeForTurn({ messages, baselineMessageCount: 2 }), {});
});

test("does not report an error when the turn grew by nothing at all", () => {
  const messages = [{ role: "user", content: "first" }, errored("previous turn blew up")];
  assert.deepEqual(failureNoticeForTurn({ messages, baselineMessageCount: 2, grew: false }), {});
});

test("reports the error of this turn's assistant message", () => {
  const messages = [{ role: "user", content: "first" }, errored("old"), { role: "user", content: "x" }, errored("new boom")];
  const { raw, notice } = failureNoticeForTurn({ messages, baselineMessageCount: 2 });
  assert.equal(raw, "new boom");
  assert.equal(notice, "new boom");
});

test("composeTurnAnswer prefers the fresh answer and keeps the notice visible", () => {
  assert.equal(composeTurnAnswer({ freshAnswer: "hi", uiNotifyText: "" }), "hi");
  assert.equal(composeTurnAnswer({ freshAnswer: "", uiNotifyText: "notify" }), "notify");
  assert.equal(composeTurnAnswer({ freshAnswer: "", uiNotifyText: "" }), "");
  assert.equal(
    composeTurnAnswer({ freshAnswer: "", uiNotifyText: "", failureNotice: "boom" }),
    "⚠️ 模型调用失败：boom",
  );
  // notify 不再压掉错误提示
  assert.equal(
    composeTurnAnswer({ freshAnswer: "", uiNotifyText: "notify", failureNotice: "boom" }),
    "notify\n\n⚠️ 模型调用失败：boom",
  );
  // 半截文本 + 错误收尾：两样都要给用户
  assert.equal(
    composeTurnAnswer({ freshAnswer: "partial", uiNotifyText: "", failureNotice: "boom" }),
    "partial\n\n⚠️ 模型调用失败：boom",
  );
});

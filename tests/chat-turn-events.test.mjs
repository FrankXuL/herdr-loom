import test from "node:test";
import assert from "node:assert/strict";
import { activity, acknowledgement, decideTurn, evidence, isProviderOutput, matchesPrompt, terminalResult } from "../mods/chat/turn-events.js";

test("activity unifies busy phases and approval waits", () => {
  assert.deepEqual(activity({ phase: "working" }), { busy: true, waiting: false });
  assert.deepEqual(activity({ phase: "compacting", dialogsPending: true }), { busy: true, waiting: true });
  assert.deepEqual(activity({ phase: "idle", dialog: { id: "approval" } }), { busy: false, waiting: true });
  assert.deepEqual(activity(), { busy: false, waiting: false });
});

test("prompt matching preserves composer, queued, truncation, slash and image rules", () => {
  const prompt = { text: "write a small poem", images: [] };
  assert.equal(matchesPrompt({ kind: "user", source: "composer", text: prompt.text }, prompt), true);
  assert.equal(matchesPrompt({ kind: "user", source: "queued", text: prompt.text }, prompt), true);
  assert.equal(matchesPrompt({ kind: "user", parent: "assistant", source: "composer", text: prompt.text }, prompt), false);
  assert.equal(matchesPrompt({ kind: "user", source: "editor", text: prompt.text }, prompt), false);
  assert.equal(matchesPrompt({ kind: "user", source: "composer", text: `${"x".repeat(256_000)}…` }, { text: `${"x".repeat(256_001)}` }), true);
  assert.equal(matchesPrompt({ kind: "user", source: "composer", text: "/help" }, { text: "  /help with this" }), true);
  assert.equal(matchesPrompt({ kind: "user", source: "composer", text: "image prompt", images: 1 }, { text: "different text", images: ["img"] }), true);
  assert.equal(matchesPrompt({ kind: "user", source: "composer", text: "image prompt", images: 0 }, { text: "different text", images: ["img"] }), false);
});

test("evidence is fresh, top-level and allows a baseline streaming assistant to finish", () => {
  const oldFinal = { id: "old", kind: "assistant", text: "old answer" };
  const streaming = { id: "stream", kind: "assistant", streaming: false, text: "finished" };
  const prompt = { id: "prompt", kind: "user", source: "composer", text: "current" };
  const items = [
    oldFinal,
    { id: "nested", parent: "tool-call", kind: "assistant", text: "nested answer" },
    { id: "nested-tool", parent: "assistant", kind: "tool" },
    prompt,
    streaming,
  ];
  assert.deepEqual(evidence(items, {
    baseIds: ["old", "stream"], baseStreamingIds: ["stream"], prompt: { text: "current", images: [] },
  }), { final: streaming, prompt, providerOutput: false, errorNotice: null });
  assert.equal(isProviderOutput({ kind: "tool" }), true);
  assert.equal(isProviderOutput({ kind: "tool", parent: "assistant" }), false);
  assert.equal(isProviderOutput({ kind: "assistant", stopReason: "error" }), false);
  assert.equal(evidence([{ id: "fresh-tool", kind: "tool" }]).providerOutput, true);
  assert.deepEqual(evidence([{ id: "fresh-tool", parent: "assistant", kind: "tool" }]), { final: null, prompt: null, providerOutput: false, errorNotice: null });
});

test("evidence keeps only fresh top-level error notices unless a later final reply supersedes them", () => {
  const error = { id: "error", kind: "notice", level: "error", text: "provider refused" };
  const reply = { id: "reply", kind: "assistant", streaming: false, stopReason: "settled", text: "recovered" };
  assert.equal(evidence([
    { ...error, id: "old-error" },
    { ...error, id: "nested-error", parent: "assistant" },
    error,
  ], { baseIds: ["old-error"] }).errorNotice, error);
  assert.equal(evidence([error, reply]).errorNotice, null);
  assert.equal(evidence([reply, error]).errorNotice, error);
});

test("fresh top-level tool and user boundaries clear earlier finals but preserve output evidence", () => {
  const prompt = { id: "prompt", kind: "user", source: "composer", text: "work" };
  const error = { id: "error", kind: "assistant", streaming: false, stopReason: "error", text: "failed before tool" };
  const aborted = { id: "aborted", kind: "assistant", streaming: false, stopReason: "aborted", text: "stopped before tool" };
  const tool = { id: "tool", kind: "tool", text: "tool succeeded" };
  assert.deepEqual(evidence([prompt, error, tool], { prompt: { text: "work" } }), {
    final: null, prompt, providerOutput: true, errorNotice: null,
  });
  assert.deepEqual(evidence([prompt, aborted, tool], { prompt: { text: "work" } }), {
    final: null, prompt, providerOutput: true, errorNotice: null,
  });

  const reply = { id: "reply", kind: "assistant", streaming: false, stopReason: "settled", text: "new reply" };
  assert.equal(evidence([reply, { ...tool, parent: "reply" }]).final, reply, "nested tool does not clear the final");
  assert.equal(evidence([reply, { ...tool, id: "old-tool" }], { baseIds: ["old-tool"] }).final, reply, "baseline tool does not clear the final");
  const baselineStreaming = { id: "stream", kind: "assistant", streaming: false, text: "finished after tool" };
  assert.equal(evidence([tool, baselineStreaming], { baseIds: ["stream"], baseStreamingIds: ["stream"] }).final, baselineStreaming);
  assert.deepEqual(decideTurn({ phase: "idle", busySeen: true, providerOutput: true }), { accepted: true, status: "completed" });
});

test("acknowledgements map host dispositions and only qualifying auto ACKs supersede", () => {
  assert.deepEqual(acknowledgement(), { disposition: "started", status: "running", supersedes: false });
  assert.deepEqual(acknowledgement("queued", "auto"), { disposition: "queued", status: "starting", supersedes: false });
  assert.deepEqual(acknowledgement("handled", "auto"), { disposition: "handled", status: "completed", supersedes: false });
  assert.deepEqual(acknowledgement("stopped", "auto"), { disposition: "stopped", status: "stopped", supersedes: false });
  assert.deepEqual(acknowledgement("pending", "auto"), { disposition: "pending", status: "running", supersedes: false });
  assert.deepEqual(acknowledgement("pending", "auto", { accepted: true }), { disposition: "pending", status: "running", supersedes: true });
  assert.deepEqual(acknowledgement("started", "queue"), { disposition: "started", status: "running", supersedes: false });
});

test("terminalResult keeps explicit terminal text, falls back to stream text and clears steered tails", () => {
  assert.equal(terminalResult("stopped", { result: " explicit ", streamText: "stream" }), " explicit ");
  assert.equal(terminalResult("failed", { result: "  ", streamText: " streamed tail " }), " streamed tail ");
  assert.equal(terminalResult("stopped", { result: null, streamText: "partial", steered: true }), null);
  assert.equal(terminalResult("failed", { result: "", streamText: "  " }), "");
  assert.equal(terminalResult("completed", { result: "done", streamText: "ignored" }), "done");
  assert.equal(terminalResult("handled", { result: null, streamText: "ignored" }), null);
});

test("decideTurn keeps idle and approval waits open until the turn is confirmed", () => {
  assert.deepEqual(decideTurn({ phase: "idle", hasPrompt: true }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", waiting: true, accepted: true, busySeen: true }), { accepted: true, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", waiting: true, disposition: "pending", hasPrompt: true, busySeen: true }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "working", busySeen: true, hasPrompt: true }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", disposition: "pending", hasPrompt: true, busySeen: true }), { accepted: true, status: "completed" });
  assert.deepEqual(decideTurn({ phase: "idle", disposition: "queued", hasPrompt: true, busySeen: true }), { accepted: true, status: "completed" });
  assert.deepEqual(decideTurn({ phase: "working", disposition: "started" }), { accepted: true, status: null });
});

test("error notices fail only after idle, approvals, stops and queued ownership are resolved", () => {
  const errorNotice = { id: "notice", kind: "notice", level: "error" };
  assert.deepEqual(decideTurn({ phase: "working", errorNotice, disposition: "pending", hasPrompt: true, busySeen: true }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", waiting: true, errorNotice, disposition: "pending", hasPrompt: true, busySeen: true }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", stopRequested: true, errorNotice, disposition: "pending", hasPrompt: true, busySeen: true }), { accepted: false, status: "stopped" });
  assert.deepEqual(decideTurn({ phase: "idle", queued: true, errorNotice }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", errorNotice, disposition: "pending", hasPrompt: true, busySeen: true }), { accepted: false, status: "failed" });
  assert.deepEqual(decideTurn({ phase: "idle", errorNotice, accepted: true }), { accepted: true, status: "failed" });
});

test("turn-local failure waits for a late ACK to distinguish rejected from accepted work", () => {
  const finalError = { id: "assistant-error", kind: "assistant", stopReason: "error" };
  const errorNotice = { id: "notice-error", kind: "notice", level: "error" };
  for (const evidence of [{ final: finalError }, { errorNotice }]) {
    assert.deepEqual(decideTurn({ phase: "idle", hasPrompt: true, busySeen: true, ...evidence }), { accepted: false, status: null });
    assert.deepEqual(decideTurn({ phase: "idle", hasPrompt: true, busySeen: true, disposition: "started", ...evidence }), { accepted: true, status: "failed" });
    assert.deepEqual(decideTurn({ phase: "idle", hasPrompt: true, busySeen: true, disposition: "pending", ...evidence }), { accepted: false, status: "failed" });
    assert.deepEqual(decideTurn({ phase: "idle", providerOutput: true, ...evidence }), { accepted: true, status: "failed" });
  }
});

test("decideTurn settles valid empty turns and preserves terminal errors and stops", () => {
  assert.deepEqual(decideTurn({ phase: "idle", accepted: true, busySeen: true }), { accepted: true, status: "completed" });
  assert.deepEqual(decideTurn({ phase: "idle", final: { kind: "assistant", text: "" } }), { accepted: true, status: "completed" });
  assert.deepEqual(decideTurn({ phase: "idle", final: { kind: "assistant", stopReason: "aborted" } }), { accepted: true, status: "stopped" });
  assert.deepEqual(decideTurn({ phase: "idle", final: { kind: "assistant", stopReason: "error" }, accepted: true }), { accepted: true, status: "failed" });
  assert.deepEqual(decideTurn({ phase: "working", final: { kind: "assistant", stopReason: "error" } }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", disposition: "pending", hasPrompt: true, busySeen: true, final: { stopReason: "error" } }), { accepted: false, status: "failed" });
  assert.deepEqual(decideTurn({ phase: "idle", waiting: true, final: { kind: "assistant", stopReason: "aborted" } }), { accepted: true, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", stopRequested: true, final: { kind: "assistant", stopReason: "error" } }), { accepted: false, status: "stopped" });
  assert.deepEqual(decideTurn({ phase: "idle", stopRequested: true, disposition: "pending", hasPrompt: true, busySeen: true }), { accepted: false, status: "stopped" });
  assert.deepEqual(decideTurn({ phase: "error", accepted: true, stopRequested: true }), { accepted: true, status: "failed" });
  assert.deepEqual(decideTurn({ phase: "exited", stopRequested: true }), { accepted: false, status: "stopped" });
  assert.deepEqual(decideTurn({ phase: "exited", error: "stale", stopRequested: true }), { accepted: false, status: "stopped" });
  assert.deepEqual(decideTurn({ phase: "exited" }), { accepted: false, status: "failed" });
  assert.deepEqual(decideTurn({ phase: "exited", waiting: true }), { accepted: false, status: "failed" });
  assert.deepEqual(decideTurn({ phase: "idle", final: { stopReason: "aborted" }, ignoreAborted: true }), { accepted: false, status: null });
});

test("queued work cannot consume a prior idle answer, but hard host failures close it", () => {
  assert.deepEqual(decideTurn({ phase: "idle", queued: true, busySeen: true, final: { id: "old", stopReason: "done" } }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "working", queued: true, providerOutput: true }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", queued: true, final: { stopReason: "error" } }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "idle", queued: true, final: { stopReason: "aborted" } }), { accepted: false, status: null });
  assert.deepEqual(decideTurn({ phase: "error", queued: true }), { accepted: false, status: "failed" });
});

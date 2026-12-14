import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  ENVELOPE,
  buildActivationEnvelope,
  buildRevocationEnvelope,
  stripClientEnvelopes,
} from "../mods/chat/autonomous-delegation.js";
import { enable, harness, ROOT } from "./autonomous-harness.mjs";

const source = async (file) => readFile(path.join(ROOT, "mods", "chat", file), "utf8");

test("the activation envelope carries the skill, the CLI contract and installed providers; it folds to nothing on the timeline", () => {
  const envelope = buildActivationEnvelope({
    skill: "# Delegation rules\n\nUse codex for independent test writing.",
    providers: ["codex", "claude"],
    cli: "/app/data/herdr-chat/quartz/bin/herdr-delegate",
  });
  assert.ok(envelope.startsWith(ENVELOPE.on[0]));
  assert.ok(envelope.endsWith(ENVELOPE.on[1]));
  assert.match(envelope, /Use codex for independent test writing\./);
  assert.match(envelope, /herdr-delegate dispatch/);
  assert.match(envelope, /herdr-delegate list-quotes/);
  assert.match(envelope, /Installed providers: codex, claude/);
  assert.match(envelope, /never touch|never return|never changes/i);

  const sent = `${envelope}\n\nWrite the missing test`;
  assert.equal(stripClientEnvelopes(sent), "Write the missing test", "only the person's words remain visible");
});

test("the revocation envelope folds cleanly and is brief", () => {
  const envelope = buildRevocationEnvelope();
  assert.ok(envelope.startsWith(ENVELOPE.off[0]));
  assert.ok(envelope.endsWith(ENVELOPE.off[1]));
  assert.match(envelope, /Do not invoke `herdr-delegate`/);
  assert.equal(stripClientEnvelopes(`${envelope}\n\nSteer the plan`), "Steer the plan");
});

test("activation and revocation are one-shot; re-enabling cancels a queued revocation", async (t) => {
  const h = await harness(t);
  await enable(h, t);
  const first = h.auto.takeTurnEnvelope();
  assert.match(first, /Autonomous delegation is enabled/);
  assert.equal(h.auto.takeTurnEnvelope(), "", "the envelope is never repeated within the enabled window");

  await h.auto.disable();
  const revoked = h.auto.takeTurnEnvelope();
  assert.match(revoked, /now disabled/);

  await h.auto.enable();
  const reactivated = h.auto.takeTurnEnvelope();
  assert.match(reactivated, /is enabled/, "a fresh enable replaces a queued revocation");
  assert.doesNotMatch(reactivated, /now disabled/);
});

test("the footer chip is top-level only and shows state plus remaining per-Chat budget", async () => {
  const main = await source("main.js");
  const chrome = await source("chrome.js");
  assert.match(main, /if \(!this\.sub\) \{[\s\S]*?this\.autonomous = new AutonomousDelegation\(/, "only a top-level Chat builds the coordinator");
  assert.match(main, /autoDelegateInfo\(\) \{\s*return this\.autonomous \? this\.autonomous\.snapshot\(\) : null;/);
  assert.match(chrome, /const auto = v\.autoDelegateInfo\?\.\(\);/);
  assert.match(chrome, /chip-auto-delegate/);
  assert.match(chrome, /Autonomous delegation \$\{auto\.enabled \? "on" : "off"\} · \$\{auto\.remaining\}\/\$\{auto\.max\} runs left in this Chat/);
  assert.match(chrome, /const autoW = auto \? \(tiny \? 30 : 84\) : 0;/);
  assert.match(chrome, /\+ contextW \+ autoW;/, "status room accounts for the new chip");
  assert.match(main, /case "chip:autoDelegate": return this\.toggleAutoDelegation\(!this\.autonomous\?\.isEnabled\(\), cx\);/);
});

test("/auto-delegate toggles or sets on/off identically to the chip and is never offered off a top-level Chat", async () => {
  const main = await source("main.js");
  assert.match(main, /commandList\(\) \{[\s\S]*?if \(!this\.autonomous\) return host;[\s\S]*?name: "auto-delegate"/);
  assert.match(main, /if \(name === "auto-delegate"\) \{[\s\S]*?if \(!this\.autonomous\) return;[\s\S]*?const value = rest\.trim\(\)\.toLowerCase\(\);[\s\S]*?const on = value === "on" \|\| \(!value && !this\.autonomous\.isEnabled\(\)\);[\s\S]*?this\.toggleAutoDelegation\(on, cx\);/);
  assert.match(main, /Usage: \/auto-delegate \[on\|off\]/);
});

test("enabling from the UI names the expected managed skill path and stays off", async (t) => {
  const main = await source("main.js");
  assert.match(main, /Autonomous delegation needs delegation rules at \$\{result\.path\}/);
  const h = await harness(t, { skill: null });
  const result = await h.auto.enable();
  assert.equal(result.ok, false);
  assert.match(result.path, /skills\/agent-delegation\/SKILL\.md$/);
  assert.equal(h.auto.isEnabled(), false);
});

test("user timeline cards, edit-and-resend and failed-send restore all strip the client envelopes", async () => {
  const main = await source("main.js");
  assert.match(main, /function visibleItem\(item\) \{[\s\S]*?foldClientEnvelopes\(item\.text\)/);
  assert.match(main, /timelineItems\(\) \{[\s\S]*?this\.store\.items\.map\(\(item\) => visibleItem\(item\)\)/);
  assert.match(main, /timelineRuns\(\) \{[\s\S]*?foldClientEnvelopes\(run\.text\)/);
  assert.match(main, /const typed = stripClientEnvelopes\(env \? env\[1\] : typedText\(it\)\);/);
  assert.match(main, /const visible = typeof text === "string" \? stripClientEnvelopes\(text\) : text;/);
});

test("the bridge lifetime follows the Chat and find sees the same folded items", async () => {
  const main = await source("main.js");
  assert.match(main, /this\.autonomous\?\.stop\(\);\s*\n\s*this\.delegation\?\.close\(\);/, "closing the Chat stops the folder watch");
  assert.match(main, /hostEnv: async \(\) => \(\{ \.\.\.\(p\.hostEnv \?\? \{\}\), \.\.\.\(this\.autonomous \? await this\.autonomous\.env\(\) : \{\}\) \}\)/);
  assert.doesNotMatch(main, /this\.conn\.o\.hostEnv =/, "the host env getter is passed to the Connection, never mutated after construction");
  assert.match(main, /findMatches\(f\.input\.value\(\), this\.timelineItems\(\), rows, this\.full\)/);
});

test("a new user message carries the pending envelope while the Composer draft stays untouched", async () => {
  const main = await source("main.js");
  assert.match(main, /const envelope = this\.autonomous\.takeTurnEnvelope\(\);\s*\n\s*if \(envelope\) text = `\$\{envelope\}\\n\\n\$\{text\}`;/);
  assert.doesNotMatch(main, /takeTurnEnvelope\(\)[\s\S]{0,120}?composer\.set\(/, "an envelope never mutates the Composer draft");
});

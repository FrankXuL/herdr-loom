// herdr-delegate: the local CLI a Primary Agent runs to talk to its owning
// top-level Chat (ADR-0004). It never opens a listening socket: it writes one
// atomic request file into the per-Chat mailbox and synchronously polls for the
// Chat's response. While autonomous delegation is off, `gate.json` makes every
// invocation fail locally in milliseconds.
//
// Usage:
//   herdr-delegate dispatch --provider <provider> --instruction <text> [--quote <ref> ...]
//   herdr-delegate dispatch --session <sessionId> --instruction <text> [--quote <ref> ...]
//   herdr-delegate list-sessions
//   herdr-delegate list-quotes
//
// Environment (injected only into a top-level Chat's primary host):
//   HERDR_CHAT_ID, HERDR_CHAT_DELEGATE_DIR, HERDR_CHAT_DELEGATE_TOKEN,
//   HERDR_CHAT_DELEGATE_CLI

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const EXIT = {
  ok: 0,
  failed: 1,
  invalid: 2,
  disabled: 3,
  timeout: 4,
  budget: 5,
};

const ERROR_EXIT = {
  delegation_disabled: EXIT.disabled,
  unauthorized: EXIT.disabled,
  invalid_target: EXIT.invalid,
  session_busy: EXIT.invalid,
  invalid_provider: EXIT.invalid,
  invalid_instruction: EXIT.invalid,
  invalid_quote: EXIT.invalid,
  unknown_quote_ref: EXIT.invalid,
  run_not_completed: EXIT.invalid,
  unknown_action: EXIT.invalid,
  budget_per_turn: EXIT.budget,
  budget_concurrent: EXIT.budget,
  budget_per_chat: EXIT.budget,
};

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
}

function fail(code, message, extra = {}) {
  emit({ ok: false, error: { code, message }, ...extra });
  process.exitCode = ERROR_EXIT[code] ?? EXIT.failed;
}

function usage(message) {
  fail("invalid_instruction", message);
  process.stderr.write(
    "herdr-delegate dispatch --provider <provider> --instruction <text> [--quote <ref> ...]\n"
    + "herdr-delegate dispatch --session <sessionId> --instruction <text> [--quote <ref> ...]\n"
    + "herdr-delegate list-sessions\n"
    + "herdr-delegate list-quotes\n",
  );
}

function parseDispatch(argv) {
  const payload = { quotes: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // Only a missing token is an error: an instruction may itself start with
    // `--` or `---`, and `--flag=value` carries its value inline.
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq > 2 ? arg.slice(0, eq) : arg;
    const inline = eq > 2 ? arg.slice(eq + 1) : null;
    const value = () => {
      if (inline != null) return inline;
      const next = argv[++i];
      if (next == null) throw new Error(`${name} needs a value`);
      return next;
    };
    switch (name) {
      case "--provider": payload.provider = value(); break;
      case "--instruction": payload.instruction = value(); break;
      case "--quote": payload.quotes.push(value()); break;
      case "--quotes": payload.quotes.push(...value().split(",").filter(Boolean)); break;
      case "--session":
      case "--session-id": payload.sessionId = value(); break;
      case "--kind": payload.kind = value(); break;
      case "--timeout": payload.timeout = Number(value()); break;
      case "--help": payload.help = true; break;
      default:
        if (name.startsWith("--")) throw new Error(`Unknown option: ${name}`);
        payload.instruction = payload.instruction ? `${payload.instruction} ${arg}` : arg;
    }
  }
  return payload;
}

async function readGate(dir) {
  try {
    const text = await readFile(path.join(dir, "gate.json"), "utf8");
    const gate = JSON.parse(text);
    return gate && typeof gate === "object" ? gate : null;
  } catch {
    return null;
  }
}

async function writeAtomic(file, text) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, file);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "help") {
    usage("herdr-delegate needs a subcommand: dispatch, list-sessions, or list-quotes");
    return;
  }
  if (command !== "dispatch" && command !== "list-quotes" && command !== "list-sessions") {
    usage(`Unknown herdr-delegate subcommand: ${command}`);
    return;
  }

  const dir = process.env.HERDR_CHAT_DELEGATE_DIR;
  const token = process.env.HERDR_CHAT_DELEGATE_TOKEN;
  if (!dir || !token) {
    fail("delegation_disabled", "herdr-delegate is only available inside a top-level Chat with autonomous delegation enabled");
    return;
  }
  const gate = await readGate(dir);
  if (!gate || gate.enabled !== true) {
    fail("delegation_disabled", "Autonomous delegation is off for this Chat");
    return;
  }
  if (gate.chatId !== process.env.HERDR_CHAT_ID || gate.token !== token) {
    fail("unauthorized", "This delegation token does not belong to the running primary host");
    return;
  }

  let payload = {};
  if (command === "dispatch") {
    try {
      payload = parseDispatch(rest);
    } catch (error) {
      usage(error.message);
      return;
    }
    if (payload.help) {
      usage("herdr-delegate dispatch --provider <provider> --instruction <text> [--quote <ref> ...]");
      return;
    }
  }

  const id = randomUUID();
  const requestsDir = path.join(dir, "requests");
  const responsesDir = path.join(dir, "responses");
  await mkdir(requestsDir, { recursive: true });
  await mkdir(responsesDir, { recursive: true });

  const request = { id, token, action: command, payload };
  const requestFile = path.join(requestsDir, `${id}.json`);
  const responseFile = path.join(responsesDir, `${id}.json`);
  await writeAtomic(requestFile, JSON.stringify(request) + "\n");

  const timeout = Number.isFinite(payload.timeout) && payload.timeout > 0 ? payload.timeout : 15_000;
  const deadline = Date.now() + timeout;
  let response = null;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(responseFile, "utf8");
      response = JSON.parse(text);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  await unlink(requestFile).catch(() => {});
  await unlink(responseFile).catch(() => {});

  if (!response) {
    fail("timeout", "The Chat did not answer the delegation request in time");
    return;
  }
  if (!response.ok) {
    emit(response);
    process.exitCode = ERROR_EXIT[response.error?.code] ?? EXIT.failed;
    return;
  }
  emit(response);
  process.exitCode = EXIT.ok;
}

main().catch((error) => {
  fail("failed", error?.message ?? String(error));
});

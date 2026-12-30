// Provider history roots can be redirected by the host CLI's environment
// (for example CLAUDE_CONFIG_DIR). Fixture tests must not inherit those
// overrides from the machine running the suite, or their temp home is ignored.
export const PROVIDER_ENV_NAMES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_HOME",
  "PI_CODING_AGENT_SESSION_DIR",
  "TAKUMI_CONFIG_HOME",
];

export function withoutProviderEnv(env = process.env) {
  const clean = { ...env };
  for (const name of PROVIDER_ENV_NAMES) delete clean[name];
  return clean;
}

export function isolateProviderEnv() {
  for (const name of PROVIDER_ENV_NAMES) delete process.env[name];
}

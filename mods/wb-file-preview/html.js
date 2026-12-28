import { exec } from "herdr";

function fileUrl(path) {
  const value = String(path ?? "");
  if (!value.startsWith("/")) return null;
  return `file://${value.split("/").map(encodeURIComponent).join("/")}`;
}

const DEFAULT_BROWSER_LOOKUP = 'ObjC.import("AppKit"); ObjC.unwrap($.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com")).path)';

export async function openHtmlPreview(path, on = null) {
  if (on !== null) return { ok: false, message: "Herdr Browser can only open a local HTML file." };
  const url = fileUrl(path);
  if (!url) return { ok: false, message: "Herdr Browser needs an absolute HTML file path." };

  try {
    const result = await exec("herdr-web-browser", ["open", url, "--show"], { on: null });
    return result?.code === 0
      ? { ok: true, message: "Opened in Herdr Browser." }
      : { ok: false, message: "Herdr Browser could not open this file." };
  } catch {
    return { ok: false, message: "Herdr Browser is unavailable." };
  }
}

export async function openInDefaultBrowser(path, on = null) {
  if (on !== null) return { ok: false, message: "The default browser can only open a local HTML file." };
  const url = fileUrl(path);
  if (!url) return { ok: false, message: "The default browser needs an absolute HTML file path." };

  try {
    const lookup = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", DEFAULT_BROWSER_LOOKUP], { on: null });
    const browserPath = String(lookup.stdout ?? "").trim();
    if (lookup.code !== 0 || !browserPath.startsWith("/")) {
      return { ok: false, message: "No default browser is set for web pages." };
    }

    const result = await exec("/usr/bin/open", ["-a", browserPath, url], { on: null });
    return result.code === 0
      ? { ok: true, message: "Opened in Default Browser." }
      : { ok: false, message: "The default browser could not open this file." };
  } catch {
    return { ok: false, message: "The default browser could not open this file." };
  }
}

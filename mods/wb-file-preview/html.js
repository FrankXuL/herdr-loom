import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, theme } from "herdr";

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

async function openInDefaultBrowser(path, on) {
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

function previewButton(id, label, t, onClick) {
  return h_flex().id(id).h(30).px(11).flex_none().items_center().justify_center().rounded_full()
    .bg(t.accent).text_color(t.solid_foreground ?? t.background).cursor_pointer().text_size(12)
    .on_click(onClick).child(label);
}

export function htmlPreview(path, on = null, state = {}) {
  const t = theme();
  const dirty = Boolean(state.dirty);
  const savedPage = dirty
    ? "Open the saved HTML file in your browser to see the page. Save the source first to include unsaved changes."
    : "Open the saved file in your browser to see the page.";
  const status = state.browserResult?.message
    ?? (state.browserResult ? (state.browserResult.ok ? "Opened in Herdr Browser." : "Browser preview unavailable.") : null);

  return v_flex().id("html-preview").w_full().flex_1().min_h(0).items_center().justify_center().p(14)
    .child(v_flex().id("html-preview-saved-page").w_full().max_w(460).gap(10).rounded(12).border_1()
      .border_color(t.border).bg(t.background).p(14)
      .child(div().text_size(14).text_color(t.foreground).child("HTML preview"))
      .child(div().text_size(12).text_color(t.muted).child(savedPage))
      .when(Boolean(status), (el) => el.child(div().id("html-preview-browser-status").text_size(12)
        .text_color(state.browserResult?.ok === false ? t.warning ?? t.muted : t.muted).child(status)))
      .when(on === null, (el) => el.child(h_flex().id("html-preview-actions").flex_wrap().gap(8)
        .child(previewButton("html-preview-open-default", "Open in Default Browser", t, (_event, cx) => {
          cx.spawn(async (cx) => {
            const result = await openInDefaultBrowser(path, on);
            if (state.onChange) state.onChange(result, cx);
            else { state.browserResult = result; cx.notify(); }
          });
        }))))
      .when(on !== null, (el) => el.child(div().id("html-preview-remote-note").text_size(12)
        .text_color(t.dim).child("Browser preview is available only for local files."))));
}

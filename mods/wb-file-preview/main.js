import IdeEditor from "./base/main.js";
import { activeSpace, openInEditor, project, relTo } from "./base/common.js";
import { resolveLink } from "./base/links.js";
import { div } from "gpui-kit";
import { props, checking, panes, focused, theme, openOverlay } from "herdr";
import { openHtmlPreview, openInDefaultBrowser } from "./html.js";
import { prepareMarkdown, markdownBody, hasMarkdownImages } from "./mermaid.js";

const isMarkdown = (path) => /\.(md|markdown)$/i.test(path ?? "");
const isHtml = (path) => /\.html?$/i.test(path ?? "");
const hasMermaid = (text) => /(?:^|\n)\s*(?:`{3,}|~{3,})\s*mermaid\b/i.test(text);

export default class FilePreview extends IdeEditor {
  init(_props, cx) {
    const p = props() ?? {};
    this.restoreKey = p.restoreKey ?? null;
    this.paneId = p.pane ?? null;
    this.space = p.space ?? null;
    this.initialMarkdownMode = p.view === "source" ? "source" : "preview";
    this.initialMarkdownModePending = true;
    this.markdownPrepared = null;
    this.markdownPreparedSource = null;
    this.markdownPrepareState = "idle";
    this.markdownPrepareAt = 0;
    this.markdownPreviewStamp = null;
    this.defaultBrowserResult = null;
    this.herdrBrowserOpened = false;

    super.init(_props, cx);

    if (isHtml(this.b.path) && this.b.on === null && p.view !== "source" && !p.line && !this.restoreKey && !checking()) {
      const path = this.b.path;
      cx.spawn(async (eventCx) => {
        const result = await openHtmlPreview(path, null);
        if (result?.ok) this.herdrBrowserOpened = true;
        eventCx?.notify();
      });
    }
  }

  show(b, text, saved = null) {
    const keepPreview = b.markdown && b.mdPreview;
    super.show(b, text, saved);
    if (!b.markdown || !b.code) return;
    if (this.initialMarkdownModePending) {
      b.mdPreview = this.initialMarkdownMode === "preview";
      this.initialMarkdownModePending = false;
    } else {
      b.mdPreview = keepPreview;
    }
    this.markdownPreparedSource = null;
    this.markdownPrepared = null;
    this.markdownPrepareState = "idle";
    this.markdownPreviewStamp = null;
    this.markdownPrepareAt++;
  }

  tick(cx) {
    super.tick(cx);
    const b = this.b;
    if (b.markdown && b.mdPreview && b.code) this.prepareMarkdownPreview(cx);
  }

  command(command, cx) {
    const b = this.b;
    if (command === "preview" && b.markdown) {
      const wasPreview = b.mdPreview;
      super.command(command, cx);
      b.sectionAt = 0;
      if (wasPreview && !b.mdPreview) b.code?.focus();
      else if (!wasPreview && b.mdPreview) this.prepareMarkdownPreview(cx, true);
      return;
    }
    super.command(command, cx);
  }

  openFind(replace, cx) {
    const wasPreview = this.b.mdPreview;
    super.openFind(replace, cx);
    if (wasPreview && !this.b.mdPreview) this.markdownPrepareAt++;
  }

  followLink(b, url, cx) {
    const root = b.root ?? project()?.path ?? null;
    const link = resolveLink(url, b.path, root);
    if (link.kind !== "file") return super.followLink(b, url, cx);

    openInEditor({
      space: this.space ?? activeSpace()?.id ?? null,
      kind: "file",
      path: link.path,
      on: b.on,
      root,
      rel: relTo(root, link.path),
      preview: true,
    });
  }

  prepareMarkdownPreview(cx, force = false) {
    const b = this.b;
    if (!b.code || !b.mdPreview) return;
    const sectionAt = b.sectionAt ?? 0;
    const stamp = { code: b.code, view: b.view, sectionAt };
    if (!force && this.markdownPreviewStamp?.code === stamp.code && this.markdownPreviewStamp?.view === stamp.view
      && this.markdownPreviewStamp?.sectionAt === stamp.sectionAt) return;
    this.markdownPreviewStamp = stamp;
    const text = b.code.value().slice(sectionAt);
    if (!hasMermaid(text) && !hasMarkdownImages(text)) {
      if (this.markdownPreparedSource !== null) {
        this.markdownPrepareAt++;
        this.markdownPreparedSource = null;
        this.markdownPrepared = null;
        this.markdownPrepareState = "idle";
      }
      return;
    }
    if (text === this.markdownPreparedSource) {
      if (this.markdownPrepareState === "pending" || this.markdownPrepareState === "ready") return;
      if (!force && this.markdownPrepareState === "failed") return;
    }

    const generation = ++this.markdownPrepareAt;
    this.markdownPreparedSource = text;
    this.markdownPrepared = null;
    this.markdownPrepareState = "pending";
    cx.spawn(async (eventCx) => {
      let prepared = null;
      let failed = false;
      try {
        prepared = await prepareMarkdown(text, this.uid, {
          projectRoot: b.on === null ? (b.root ?? project()?.path ?? null) : null,
          resolveImage: (url) => {
            if (b.on !== null) return null;
            const root = b.root ?? project()?.path ?? null;
            if (!root) return null;
            const link = resolveLink(url, b.path, root);
            if (link.kind !== "file") return null;
            const insideRoot = link.path === root || link.path.startsWith(`${root.replace(/\/$/, "")}/`);
            return insideRoot && /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(link.path) ? link.path : null;
          },
        });
      } catch { failed = true; }
      const current = this.b;
      if (generation !== this.markdownPrepareAt) return;
      if (!current.mdPreview || !current.code || current.code.value().slice(current.sectionAt ?? 0) !== text) {
        this.markdownPrepareState = "idle";
        return;
      }
      this.markdownPrepared = prepared;
      this.markdownPrepareState = failed ? "failed" : "ready";
      eventCx?.notify();
    });
  }

  isTarget() {
    if (!this.shown()) return false;
    const tab = this.me()?.tab;
    const mine = panes().filter((pane) => pane.tab === tab && ["ide-editor", "wb-file-preview"].includes(pane.mod));
    if (this.paneId && !mine.some((pane) => pane.pane === this.paneId)) return false;
    if (mine.length <= 1) return true;
    const active = panes().find((pane) => pane.pane === focused()?.pane);
    return active?.mod === "wb-file-preview" && active.tab === tab && (!this.paneId || active.pane === this.paneId);
  }

  button(id, text, primary, action, t) {
    if (id === "ed-md" && text === "Edit") text = "View Source";
    if (id === "ed-md") {
      return super.button(id, text, primary, (cx) => {
        const wasPreview = this.b.mdPreview;
        action(cx);
        if (wasPreview && !this.b.mdPreview) this.b.code?.focus();
        else if (this.b.mdPreview) this.prepareMarkdownPreview(cx, true);
      }, t);
    }
    if (id === "file-preview-open-default") {
      const tip = this.b.dirty
        ? "Opens the saved HTML file. Save first to include your edits."
        : "Open this file in your default browser.";
      return super.button(id, text, primary, action, t).tooltip(tip);
    }
    if (id === "file-preview-refresh-herdr") {
      const tip = this.b.dirty
        ? "Refreshes the saved HTML file. Save first to include your edits."
        : "Refresh in Herdr Browser.";
      return super.button(id, text, primary, action, t).tooltip(tip);
    }
    return super.button(id, text, primary, action, t);
  }

  breadcrumb(b, t) {
    let toolbar = super.breadcrumb(b, t);
    if (isMarkdown(b.path) && b.sectionAt > 0) {
      toolbar = toolbar.child(this.button("file-preview-top", "Back to top", false, (cx) => {
        b.sectionAt = 0;
        b.view++;
        this.prepareMarkdownPreview(cx);
        cx.notify();
      }, t));
    }
    if (isHtml(b.path) && b.on === null) {
      if (this.herdrBrowserOpened) {
        toolbar = toolbar.child(this.button("file-preview-refresh-herdr", "Refresh", false, (cx) => {
          cx.spawn(async (eventCx) => {
            const result = await openHtmlPreview(b.path, b.on);
            if (result?.ok) this.herdrBrowserOpened = true;
            eventCx?.notify();
          });
        }, t));
      }
      toolbar = toolbar.child(this.button("file-preview-open-default", "Open in Default Browser", false, (cx) => {
        cx.spawn(async (eventCx) => {
          this.defaultBrowserResult = await openInDefaultBrowser(b.path, b.on);
          eventCx?.notify();
        });
      }, t));
      if (this.defaultBrowserResult?.ok === false) {
        toolbar = toolbar.child(div().id("file-preview-default-status").text_size(11).text_color(t.dim).child("Could not open default browser"));
      }
    }
    if (b.viewer === "image" && b.on === null && b.pages?.[0]?.src) {
      toolbar = toolbar.child(this.button("file-preview-enlarge", "Enlarge", false, () => {
        openOverlay({ mod: "chat", kind: "dialog", width: 0.85, height: 0.85, props: { viewer: { path: b.pages?.[0]?.src, w: b.pages?.[0]?.w ?? null, h: b.pages?.[0]?.h ?? null } } });
      }, t));
    }
    return toolbar;
  }

  body(b, t) {
    if (!b.markdown || !b.mdPreview || !b.code) return super.body(b, t);
    const text = b.code.value().slice(b.sectionAt ?? 0);
    return div().id(`file-md-${this.uid}-${b.view}`).flex_1().min_h(0).overflow_y_scrollbar().px(32).py(20)
      .child(markdownBody({
        id: `file-md-content-${this.uid}-${b.view}`,
        text,
        onLinkClick: (url, eventCx) => this.followLink(b, url, eventCx),
        prepared: this.markdownPreparedSource === text ? this.markdownPrepared : null,
      }));
  }
}

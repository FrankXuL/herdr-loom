import { View, div } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { props, shared, setShared, readTextFile, theme, checking, notify } from "herdr";
import { findHeading, resolveLink } from "./links.js";
import { htmlPreview, openHtmlPreview } from "./html.js";

const OPEN = "ide.open";
const FILETABS = "ide.filetabs";
const DIRTY = "ide.dirty";
const isMarkdown = (path) => /\.(md|markdown)$/i.test(path ?? "");
const isHtml = (path) => /\.html?$/i.test(path ?? "");
const stamp = () => `${Date.now()}-${Math.random()}`;

export default class FilePreview extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.uid = p.uid ?? "";
    this.path = p.path ?? "";
    this.name = this.path.split("/").pop() || "Preview";
    this.space = p.space ?? null;
    this.on = p.on ?? null;
    this.root = p.root ?? null;
    this.rel = p.rel ?? null;
    this.text = "";
    this.loading = false;
    this.error = null;
    this.renderVersion = 0;
    this.sectionAt = 0;
    this.htmlState = { browserResult: null };
    if (checking() || !this.path) return;
    cx.spawn(async (eventCx) => {
      if (isHtml(this.path)) await this.openBrowserPreview(eventCx);
      else await this.load(eventCx);
    });
  }

  sourceEntry() {
    return Object.entries(shared(FILETABS) ?? {}).find(([uid, e]) => uid !== this.uid && e.space === this.space
      && e.kind === "file" && (e.view ?? "source") === "source" && e.path === this.path && (e.on ?? null) === this.on) ?? null;
  }

  sourceDirty() {
    const source = this.sourceEntry();
    return Boolean(source && (shared(DIRTY) ?? {})[source[0]]);
  }

  async load(cx) {
    if (this.loading) return;
    this.loading = true;
    this.error = null;
    try {
      const text = await readTextFile(this.path, { on: this.on });
      if (text === null) this.error = "Herdr could not read this file. It may be missing, too large, or not text.";
      else if (text !== this.text) {
        this.text = text;
        this.sectionAt = 0;
        this.renderVersion++;
      }
    } catch (error) {
      this.error = String(error?.message ?? error);
    } finally {
      this.loading = false;
      cx?.notify();
    }
  }

  async openBrowserPreview(cx) {
    try {
      this.htmlState.browserResult = await openHtmlPreview(this.path, this.on);
    } catch (error) {
      this.htmlState.browserResult = { ok: false, message: String(error?.message ?? error) };
    }
    cx?.notify();
  }

  openSource() {
    const own = (shared(FILETABS) ?? {})[this.uid];
    setShared(OPEN, {
      space: this.space,
      kind: "file",
      path: this.path,
      on: this.on,
      root: this.root,
      rel: this.rel,
      view: "source",
      closeAfterOpenTab: own?.tab ?? null,
      at: stamp(),
    });
  }

  backToTop(cx) {
    if (!this.sectionAt) return;
    this.sectionAt = 0;
    this.renderVersion++;
    cx?.notify();
  }

  followLink(url, cx) {
    const link = resolveLink(url, this.path, this.root);
    if (link.kind === "web") cx.open_url(link.url);
    else if (link.kind === "anchor") {
      const at = findHeading(this.text, link.slug);
      if (at === null) notify({ title: "Section not found", body: `#${link.slug}`, level: "warning" });
      else { this.sectionAt = at; this.renderVersion++; cx.notify(); }
    } else if (link.kind === "file") {
      setShared(OPEN, {
        space: this.space, kind: "file", path: link.path, on: this.on, root: this.root,
        preview: true, at: stamp(),
      });
    } else notify({ title: "Can't open this link", body: url, level: "warning" });
  }

  button(id, label, primary, action, t) {
    return div().id(id).h(25).px(9).flex().items_center().justify_center().rounded(5)
      .border_1().border_color(primary ? t.accent : t.border).bg(primary ? t.accent : t.background)
      .text_color(primary ? t.background : t.foreground).text_size(11.5).font_semibold().cursor_pointer()
      .hover((e) => e.bg(primary ? t.accent : t.hover)).on_click((_e, cx) => action(cx)).child(label);
  }

  render() {
    const t = theme(), dirty = this.sourceDirty();
    const toolbar = h_flex().h(36).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome)
      .child(div().min_w(0).flex_1().truncate().text_size(12).text_color(t.dim).child(this.path))
      .when(this.sectionAt > 0, (el) => el.child(this.button("file-preview-top", "Back to top", false, (cx) => this.backToTop(cx), t)))
      .when(isMarkdown(this.path), (el) => el.child(this.button("file-preview-refresh", "Refresh", false, (cx) => cx.spawn(async (eventCx) => this.load(eventCx)), t)))
      .when(isHtml(this.path) && !this.on, (el) => el.child(this.button("file-preview-browser-refresh", "Refresh in Herdr Browser", false,
        (cx) => cx.spawn(async (eventCx) => this.openBrowserPreview(eventCx)), t)))
      .child(this.button("file-preview-source", "View Source", true, () => this.openSource(), t));

    let body;
    if (isHtml(this.path)) {
      body = htmlPreview(this.path, this.on, {
        dirty,
        browserResult: this.htmlState.browserResult,
        onChange: (result, cx) => { this.htmlState.browserResult = result; cx?.notify(); },
      });
    } else if (this.error) {
      body = v_flex().flex_1().items_center().justify_center().gap(8).px(20).text_color(t.dim)
        .child(div().text_color(t.foreground).child(`Could not read ${this.name}`))
        .child(div().max_w(620).text_size(12).child(this.error));
    } else if (this.loading) {
      body = div().flex_1().flex().items_center().justify_center().text_color(t.dim).child("Loading preview…");
    } else if (isMarkdown(this.path)) {
      body = v_flex().id(`file-md-${this.uid}-${this.renderVersion}`).flex_1().min_h(0).overflow_y_scrollbar().px(32).py(20)
        .when(dirty, (el) => el.child(div().mb(14).px(12).py(8).rounded(6).bg(t.raised).text_size(12).text_color(t.dim)
          .child("The source tab has unsaved edits. This preview shows the saved file; your edits remain in the source tab.")))
        .child(TextView.markdown(`file-md-content-${this.uid}-${this.renderVersion}`, this.text.slice(this.sectionAt)).on_link_click((url, eventCx) => this.followLink(url, eventCx)));
    } else {
      body = div().flex_1().flex().items_center().justify_center().text_color(t.dim).child("Preview is available for Markdown and HTML files.");
    }

    return v_flex().id(`wb-file-preview-${this.uid}`).size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(toolbar).child(body);
  }
}

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, spaces, props, shared, setShared, run, theme, home, readTextFile, checking, nextCommand } from "herdr";
import { resolveWelcomeModel } from "./welcome.js";
import { fileIconPath, loadFileIcons } from "./file-icons.js";

const ROOTS = "ide.roots";
const SCM = "ide.scm";
const RECENT = "ide.recent";
const OPEN = "ide.open";

const TINT = {
  js: "ansi3", mjs: "ansi3", cjs: "ansi3", jsx: "ansi6", ts: "ansi4", tsx: "ansi6",
  py: "ansi4", rs: "ansi1", go: "ansi6", json: "ansi3", md: "ansi4", tex: "ansi2",
  pdf: "ansi1", yml: "ansi5", yaml: "ansi5", toml: "ansi5", sh: "ansi2", css: "ansi5",
  html: "ansi1", png: "ansi5", jpg: "ansi5", svg: "ansi3", sql: "ansi6", lock: "dim",
};

function fileTint(name, t) {
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  return t[TINT[ext]] ?? t.muted;
}

const isGlass = (t) => /^#[0-9a-f]{8}$/i.test(t.canvas ?? "");
const paper = (t) => (isGlass(t) ? t.surface : t.background);

export default class Welcome extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.icons = null;
    if (checking()) return;
    cx.spawn(async (cx) => {
      const icons = await loadFileIcons(readTextFile, appHome);
      if (icons) { this.icons = icons; cx.notify(); }
    });
    cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") this.handle.focus();
      }
    });
  }

  render() {
    const t = theme();
    const p = props();
    const allSpaces = spaces() ?? [];
    const space = (p?.space ? allSpaces.find((s) => s.id === p.space) : null)
      ?? allSpaces.find((s) => s.active)
      ?? null;
    const model = resolveWelcomeModel({
      space,
      roots: shared(ROOTS) ?? {},
      scmMap: shared(SCM) ?? {},
      recentMap: shared(RECENT) ?? {},
      homeDir: home(),
    });
    const stop = (_e, cx) => cx.stop_propagation();

    return v_flex()
      .id("wb-home")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(paper(t))
      .text_color(t.foreground)
      .overflow_y_scrollbar()
      .items_center()
      .p(28)
      .child(
        v_flex()
          .w(560)
          .max_w_full()
          .my_auto()
          .flex_none()
          .gap(20)
          .items_center()
          .child(
            v_flex()
              .gap(8)
              .items_center()
              .child(image("frame/welcome/herdr.png").size(36).rounded(9))
              .child(div().text_size(18).font_semibold().text_color(t.foreground).child(model.projectName))
              .when(Boolean(model.displayPath), (el) =>
                el.child(div().max_w_full().truncate().text_size(12).text_color(t.dim).child(model.displayPath)),
              )
              .when(Boolean(model.branch), (el) =>
                el.child(
                  h_flex()
                    .h(22)
                    .px(9)
                    .gap(5)
                    .items_center()
                    .rounded_full()
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .text_size(11.5)
                    .text_color(t.muted)
                    .child(svg("mods/workspace-chrome/git-branch.svg").size(12).text_color(t.accent))
                    .child(div().max_w(240).truncate().child(model.branch))
                    .when(model.ahead > 0, (b) => b.child(div().text_size(10.5).text_color(t.dim).child(`↑${model.ahead}`)))
                    .when(model.behind > 0, (b) => b.child(div().text_size(10.5).text_color(t.dim).child(`↓${model.behind}`))),
                ),
              ),
          )
          .child(
            h_flex()
              .w_full()
              .flex_wrap()
              .gap(8)
              .justify_center()
              .children(
                model.actions.map((action) =>
                  h_flex()
                    .id(`wb-home-${action.id}`)
                    .h(32)
                    .px(11)
                    .gap(7)
                    .items_center()
                    .rounded(9)
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .cursor_pointer()
                    .text_size(12.3)
                    .text_color(t.foreground)
                    .hover((s) => s.bg(t.hover).border_color(t.input))
                    .on_mouse_down("left", stop)
                    .on_click(() => run(action.command, action.args))
                    .child(svg(action.icon).size(13).text_color(t.muted))
                    .child(div().child(action.label))
                    .child(div().px(5).py(1).rounded(6).bg(t.chrome).text_size(10.5).text_color(t.dim).child(action.shortcut)),
                ),
              ),
          )
          .when(model.recentFiles.length > 0, (el) =>
            el.child(
              v_flex()
                .w(460)
                .max_w_full()
                .pt(6)
                .gap(4)
                .child(div().px(8).text_size(10.5).font_semibold().text_color(t.dim).child("RECENT FILES"))
                .children(
                  model.recentFiles.map((file, i) => {
                    const fileIcon = fileIconPath(this.icons, file.rel ?? file.path ?? file.name, { dark: t.is_dark !== false });
                    return h_flex()
                      .id(`wb-home-recent-${i}`)
                      .h(28)
                      .px(8)
                      .gap(8)
                      .items_center()
                      .rounded(8)
                      .cursor_pointer()
                      .text_size(12.3)
                      .hover((s) => s.bg(t.hover))
                      .tooltip(file.path)
                      .on_mouse_down("left", stop)
                      .on_click(() =>
                        setShared(OPEN, {
                          space: model.spaceId,
                          kind: "file",
                          path: file.path,
                          on: file.on,
                          rel: file.rel,
                          root: model.projectPath || null,
                          at: `${Date.now()}-${Math.random()}`,
                        }),
                      )
                      .when(Boolean(fileIcon), (r) => r.child(image(fileIcon).w(14).h(14).flex_none()))
                      .when(!fileIcon, (r) => r.child(div().size(8).flex_none().rounded(2).bg(fileTint(file.name, t))))
                      .child(div().flex_none().font_medium().text_color(t.foreground).child(file.name))
                      .when(Boolean(file.dir), (r) =>
                        r.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(file.dir)),
                      );
                  }),
                ),
            ),
          ),
      );
  }
}

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, openOverlay, theme, exec, shared, setShared, run, spaces } from "herdr";
import { buildDirtyConfirmPayload, buildTabMenuItems } from "./menu-model.js";

const CLOSE_REQUEST = "wb.close.request";
const FILETABS = "ide.filetabs";
const ROOTS = "ide.roots";
const OPEN = "ide.open";
const CMD = "ide.editor.cmd";
const REVEAL = "ide.reveal";

function dispatchCloseRequest(payload) {
  setShared(CLOSE_REQUEST, { ...payload, at: `${Date.now()}-${Math.random()}` });
  run("wb-tabs.close_request");
}

export default class TabMenu extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.at = 0;
  }

  dismiss() {
    closeOverlay(props()?.overlay);
  }

  items() {
    const p = props() ?? {};
    const fileTabs = Object.values(shared(FILETABS) ?? {}).filter((e) => e?.space === p.space);
    const projectPath = p.space
      ? (shared(ROOTS)?.[p.space]?.path ?? spaces().find((s) => s.id === p.space)?.folder ?? null)
      : null;
    return buildTabMenuItems(p, { fileTabs, projectPath });
  }

  execute(item, cx) {
    const p = props() ?? {};
    const action = item?.action;
    if (!action) return;
    if (action.type === "run") {
      run(action.command, action.args);
    } else if (action.type === "close-request") {
      dispatchCloseRequest(action.payload);
    } else if (action.type === "open-dirty-close") {
      openOverlay({ mod: "wb-tab-menu", kind: "dialog", width: 400, props: action.props });
    } else if (action.type === "open-in-editor") {
      setShared(OPEN, { space: p.space, ...action.args, at: `${Date.now()}-${Math.random()}` });
    } else if (action.type === "split-terminal") {
      run("tab.select", { id: action.tab });
      run("pane.split", { direction: "down" });
    } else if (action.type === "editor-command") {
      setShared(CMD, { command: action.command, id: action.uid, at: `${Date.now()}-${Math.random()}` });
    } else if (action.type === "copy") {
      cx.write_to_clipboard(action.text);
    } else if (action.type === "reveal-explorer") {
      setShared(REVEAL, { path: action.path, at: Date.now() });
      run("layout.select", { stack: "sidebar", child: "view-explorer" });
      run("layout.show", { id: "sidebar" });
    } else if (action.type === "reveal-finder") {
      exec("open", ["-R", action.path]);
    }
  }

  button(id, text, kind, action, t) {
    const primary = kind === "primary";
    const danger = kind === "danger";
    return h_flex()
      .id(id)
      .h(30)
      .px(14)
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(primary ? t.solid : t.input)
      .cursor_pointer()
      .text_size(12.5)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : danger ? t.ansi1 : t.foreground)
      .hover((s) => s.opacity(0.88))
      .on_click(() => {
        action();
        this.dismiss();
      })
      .child(text);
  }

  prompt(t) {
    const p = props() ?? {};
    const save = () => dispatchCloseRequest(buildDirtyConfirmPayload(p, "save"));
    const drop = () => dispatchCloseRequest(buildDirtyConfirmPayload(p, "revert"));
    return v_flex()
      .id("wb-close-prompt")
      .track_focus(this.handle)
      .w_full()
      .p(18)
      .gap(12)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") this.dismiss();
        else if (e.key === "enter") {
          save();
          this.dismiss();
        } else return;
        cx.stop_propagation();
      })
      .child(div().text_size(15).font_semibold().child(`Save changes to ${p.name ?? "file"}?`))
      .child(div().text_color(t.muted).child("Your changes will be lost if you don't save them."))
      .child(
        h_flex()
          .gap(8)
          .justify_end()
          .child(this.button("wb-cp-drop", "Don't save", "danger", drop, t))
          .child(this.button("wb-cp-cancel", "Cancel", "plain", () => {}, t))
          .child(this.button("wb-cp-save", "Save  ⏎", "primary", save, t)),
      );
  }

  render() {
    const t = theme();
    if (props()?.mode === "close") return this.prompt(t);
    const items = this.items();
    const actionable = items.map((x, i) => (x === "-" ? -1 : i)).filter((i) => i >= 0);
    if (actionable.length && !actionable.includes(this.at)) this.at = actionable[0];
    const runItem = (item, cx) => {
      this.execute(item, cx);
      this.dismiss();
    };
    return v_flex()
      .id("wb-tab-menu")
      .track_focus(this.handle)
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (!actionable.length) {
          if (e.key === "escape") {
            this.dismiss();
            cx.stop_propagation();
          }
          return;
        }
        const k = actionable.indexOf(this.at);
        if (e.key === "escape") this.dismiss();
        else if (e.key === "down") this.at = actionable[(k + 1) % actionable.length];
        else if (e.key === "up") this.at = actionable[(k - 1 + actionable.length) % actionable.length];
        else if (e.key === "enter") runItem(items[this.at], cx);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(
        items.map((item, i) =>
          item === "-"
            ? div().h(1).mx(4).my(4).flex_none().bg(t.border)
            : h_flex()
                .id(`tm-${item.id ?? i}`)
                .h(28)
                .px(9)
                .flex_none()
                .items_center()
                .rounded(6)
                .cursor_pointer()
                .when(i === this.at, (e) => e.bg(t.selected))
                .hover((s) => s.bg(t.hover))
                .on_hover((h, cx) => {
                  if (h && this.at !== i) {
                    this.at = i;
                    cx.notify();
                  }
                })
                .on_click((_e, cx) => runItem(item, cx))
                .child(div().flex_1().truncate().child(item.label))
                .when(Boolean(item.shortcut), (e) => e.child(div().text_size(11).text_color(t.dim).child(item.shortcut))),
        ),
      );
  }
}

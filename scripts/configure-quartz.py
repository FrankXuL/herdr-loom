"""Prepare and commit Quartz layout and key changes."""

import json
import os
import pathlib
import stat
import sys
import tempfile


LEGACY_QUARTZ_KEYS = {
    "ctrl-shift-f": "mod.open:wb-omnisearch",
    "cmd-e": "mod.open:herdr-nvim",
    "cmd-o": "herdr-nvim.pick",
}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_stage(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def prepare(repo, app, stage):
    layout = read_json(repo / "layouts" / "quartz.json")

    keys = read_json(app / "keys.json")
    base_keys = read_json(repo / "keys.json")
    for section, bindings in base_keys.items():
        if not section.startswith("mod:") or not isinstance(bindings, dict):
            continue
        user_bindings = keys.get(section, {})
        if isinstance(user_bindings, dict):
            keys[section] = {**bindings, **user_bindings}

    existing_quartz = keys.get("layout:quartz", {})
    base_quartz = base_keys["layout:quartz"]

    # Keep Quartz-specific user bindings while dropping obsolete defaults
    # (including legacy herdr-nvim bindings) unless customized by the user.
    custom = {}
    for chord, command in existing_quartz.items():
        if chord in LEGACY_QUARTZ_KEYS and command == LEGACY_QUARTZ_KEYS[chord]:
            continue
        if chord in base_quartz and command == base_quartz[chord]:
            continue
        custom[chord] = command

    keys["layout:quartz"] = {**base_quartz, **custom}

    sys.path.insert(0, str(repo / "scripts"))
    from quartz_runtime import ensure_runtime

    ensure_runtime(app, {"chat"}, repo_root=repo)

    stage.mkdir(parents=True, exist_ok=True)
    write_stage(stage / "layout.json", layout)
    write_stage(stage / "keys.json", keys)


def replace_following_symlink(path, staged):
    destination = path.resolve() if path.is_symlink() else path
    mode = stat.S_IMODE(destination.stat().st_mode) if destination.exists() else None
    fd, temporary = tempfile.mkstemp(prefix=f".{destination.name}.quartz-", dir=destination.parent)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(staged.read_bytes())
        if mode is not None:
            os.chmod(temporary, mode)
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def commit(app, stage):
    replace_following_symlink(app / "layouts" / "quartz.json", stage / "layout.json")
    replace_following_symlink(app / "keys.json", stage / "keys.json")
    # Silently clear legacy optional-integration state after both config files succeed;
    # never touch any separately installed mods/herdr-nvim directory.
    stale_state = app / "quartz-integrations.json"
    if stale_state.exists() or stale_state.is_symlink():
        stale_state.unlink()


def main(args):
    command = args[0]
    if command == "prepare" and len(args) == 4:
        repo, app, stage = args[1:]
        prepare(pathlib.Path(repo), pathlib.Path(app), pathlib.Path(stage))
        return
    if command == "commit" and len(args) == 3:
        commit(pathlib.Path(args[1]), pathlib.Path(args[2]))
        return
    raise ValueError("usage: configure-quartz.py prepare <repo> <app> <stage> | commit <app> <stage>")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as error:
        print(f"Quartz configuration failed: {error}", file=sys.stderr)
        raise SystemExit(1)

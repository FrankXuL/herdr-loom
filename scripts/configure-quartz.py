"""Prepare and commit Herdr Loom layout and key changes."""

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

MYFLICKER_ICON = "mods/chat/icons/providers/myflicker.png"
LEGACY_MYFLICKER_ICON = "mods/chat/icons/providers/myflicker.svg"
MYFLICKER_MATCH = ["myflicker2", "mf", "agentmux"]


def resolve_myflicker_command():
    override = os.environ.get("HERDR_CHAT_MYFLICKER")
    if isinstance(override, str) and override.strip():
        return override.strip()
    candidate = pathlib.Path.home() / ".myflicker" / "bin" / "myflicker"
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    return "myflicker"


def merge_programs(existing, myflicker_command):
    if existing is None:
        data = {}
    elif isinstance(existing, dict):
        data = dict(existing)
    else:
        raise ValueError("programs.json must be a JSON object")
    programs = data.get("programs")
    programs = dict(programs) if isinstance(programs, dict) else {}
    default_entry = {
        "name": "MyFlicker",
        "icon": MYFLICKER_ICON,
        "tint": False,
        "tile": "#000000",
        "color": "#ffffff",
        "match": list(MYFLICKER_MATCH),
        "run": [myflicker_command],
    }
    current = programs.get("myflicker")
    if isinstance(current, dict):
        merged = {**default_entry, **current}
        if current.get("icon") == LEGACY_MYFLICKER_ICON:
            merged["icon"] = MYFLICKER_ICON
            merged["tint"] = False
        existing_match = current.get("match")
        match_list = [item for item in existing_match if isinstance(item, str)] if isinstance(existing_match, list) else []
        for alias in MYFLICKER_MATCH:
            if alias not in match_list:
                match_list.append(alias)
        merged["match"] = match_list
        programs["myflicker"] = merged
    else:
        programs["myflicker"] = default_entry
    data["programs"] = programs
    return data


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_stage(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def prepare(repo, app, stage):
    layout = read_json(repo / "layouts" / "herdr-loom.json")

    keys = read_json(app / "keys.json")
    base_keys = read_json(repo / "keys.json")
    for section, bindings in base_keys.items():
        if not section.startswith("mod:") or not isinstance(bindings, dict):
            continue
        user_bindings = keys.get(section, {})
        if isinstance(user_bindings, dict):
            keys[section] = {**bindings, **user_bindings}

    existing_quartz = keys.get("layout:quartz", {})
    existing_loom = keys.get("layout:herdr-loom", {})
    base_loom = base_keys["layout:herdr-loom"]

    old_custom = {
        chord: command
        for chord, command in existing_quartz.items()
        if not (
            chord in LEGACY_QUARTZ_KEYS and command == LEGACY_QUARTZ_KEYS[chord]
        ) and not (chord in base_loom and command == base_loom[chord])
    } if isinstance(existing_quartz, dict) else {}
    new_custom = existing_loom if isinstance(existing_loom, dict) else {}
    keys["layout:herdr-loom"] = {**base_loom, **old_custom, **new_custom}

    sys.path.insert(0, str(repo / "scripts"))
    from quartz_runtime import ensure_runtime

    ensure_runtime(app, {"chat"}, repo_root=repo)

    programs_path = app / "programs.json"
    existing_programs = read_json(programs_path) if programs_path.exists() else None
    programs = merge_programs(existing_programs, resolve_myflicker_command())

    stage.mkdir(parents=True, exist_ok=True)
    write_stage(stage / "layout.json", layout)
    write_stage(stage / "keys.json", keys)
    write_stage(stage / "programs.json", programs)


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
    replace_following_symlink(app / "layouts" / "herdr-loom.json", stage / "layout.json")
    replace_following_symlink(app / "keys.json", stage / "keys.json")
    replace_following_symlink(app / "programs.json", stage / "programs.json")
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

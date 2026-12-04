#!/usr/bin/env python3
"""
One-command publish helper for PhD & Postdoc Board.

Handles GitHub username & token/password authentication (via CLI flags, .env,
interactive prompt, or macOS Keychain), optionally extracts new photos from
photos/ with Gemini Vision, pulls remote updates safely, and pushes to GitHub.

Examples:
  ./publish.sh
  ./publish.sh --login
  ./publish.sh --username Winnie-Hsiung --password github_pat_...
  ./publish.sh -m "Add new PhD postings"
"""

import argparse
import getpass
import os
import platform
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
ENV_FILE = ROOT_DIR / ".env"
DEFAULT_USERNAME = "Winnie-Hsiung"
LIVE_URL = "https://winnie-hsiung.github.io/Phd-postdoc-board/"


def load_dotenv() -> None:
    if not ENV_FILE.exists():
        return
    for raw_line in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


def keychain_available() -> bool:
    if platform.system() != "Darwin":
        return False
    try:
        exec_path = subprocess.check_output(
            ["git", "--exec-path"],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=3,
        ).strip()
        return (Path(exec_path) / "git-credential-osxkeychain").is_file()
    except Exception:
        return False


def keychain_get() -> tuple[str, str]:
    if not keychain_available():
        return "", ""
    try:
        res = subprocess.run(
            ["git", "credential-osxkeychain", "get"],
            input="protocol=https\nhost=github.com\n\n",
            capture_output=True,
            text=True,
            timeout=5,
        )
    except subprocess.TimeoutExpired:
        return "", ""
    username, password = "", ""
    for line in res.stdout.splitlines():
        if line.startswith("username="):
            username = line.split("=", 1)[1].strip()
        elif line.startswith("password="):
            password = line.split("=", 1)[1].strip()
    return username, password


def keychain_erase() -> None:
    if not keychain_available():
        return
    try:
        subprocess.run(
            ["git", "credential-osxkeychain", "erase"],
            input="protocol=https\nhost=github.com\n\n",
            capture_output=True,
            text=True,
            timeout=5,
        )
    except subprocess.TimeoutExpired:
        pass


def keychain_store(username: str, password: str) -> bool:
    if not keychain_available():
        return False
    keychain_erase()
    try:
        res = subprocess.run(
            ["git", "credential-osxkeychain", "store"],
            input=f"protocol=https\nhost=github.com\nusername={username}\npassword={password}\n\n",
            capture_output=True,
            text=True,
            timeout=5,
        )
        return res.returncode == 0
    except subprocess.TimeoutExpired:
        return False


def save_to_dotenv(username: str, password: str) -> None:
    lines = ENV_FILE.read_text(encoding="utf-8").splitlines() if ENV_FILE.exists() else []
    updated = []
    seen = set()
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("GITHUB_USERNAME="):
            updated.append(f"GITHUB_USERNAME={username}")
            seen.add("GITHUB_USERNAME")
        elif stripped.startswith("GITHUB_TOKEN="):
            updated.append(f"GITHUB_TOKEN={password}")
            seen.add("GITHUB_TOKEN")
        else:
            updated.append(line)
    if "GITHUB_USERNAME" not in seen:
        updated.append(f"GITHUB_USERNAME={username}")
    if "GITHUB_TOKEN" not in seen:
        updated.append(f"GITHUB_TOKEN={password}")
    ENV_FILE.write_text("\n".join(updated).strip() + "\n", encoding="utf-8")
    os.chmod(ENV_FILE, 0o600)


def prompt_credentials(default_user: str = DEFAULT_USERNAME) -> tuple[str, str]:
    print("\nGitHub Login (use your GitHub Personal Access Token as the password)")
    entered_user = input(f"  Username [{default_user}]: ").strip()
    username = entered_user or default_user
    password = getpass.getpass("  Password / GitHub Token (hidden): ").strip()
    if not password:
        print("Error: Password/Token cannot be empty.", file=sys.stderr)
        sys.exit(1)
    return username, password


def run_git(args: list[str], username: str = "", password: str = "", check: bool = False) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    askpass_path = None
    try:
        if username and password:
            # Create a temporary GIT_ASKPASS helper so credentials are never printed or stored in .git/config
            fd, askpass_path = tempfile.mkstemp(prefix="git_askpass_", suffix=".sh")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\n")
                f.write('case "$1" in\n')
                f.write('  *Username*) printf "%s\\n" "$PHD_BOARD_GIT_USER" ;;\n')
                f.write('  *) printf "%s\\n" "$PHD_BOARD_GIT_PASS" ;;\n')
                f.write("esac\n")
            os.chmod(askpass_path, stat.S_IRWXU)
            env["GIT_ASKPASS"] = askpass_path
            env["GIT_TERMINAL_PROMPT"] = "0"
            env["PHD_BOARD_GIT_USER"] = username
            env["PHD_BOARD_GIT_PASS"] = password

        return subprocess.run(
            ["git", *args],
            cwd=ROOT_DIR,
            env=env,
            capture_output=True,
            text=True,
            check=check,
        )
    finally:
        if askpass_path and os.path.exists(askpass_path):
            os.remove(askpass_path)


def maybe_extract_new_photos() -> None:
    if not os.environ.get("GEMINI_API_KEY", "").strip():
        return
    print("Checking photos/ for new ad images...")
    res = subprocess.run(
        [sys.executable, str(ROOT_DIR / "scripts" / "extract_photos.py")],
        cwd=ROOT_DIR,
    )
    if res.returncode != 0:
        print("Warning: Photo extraction returned a non-zero exit code; continuing with git sync.", file=sys.stderr)


def main() -> int:
    load_dotenv()

    parser = argparse.ArgumentParser(
        description="Authenticate with GitHub (username + password/token) and publish PhD & Postdoc Board updates."
    )
    parser.add_argument("-u", "--username", help="GitHub username (e.g. Winnie-Hsiung)")
    parser.add_argument("-p", "--password", "--token", dest="password", help="GitHub Personal Access Token")
    parser.add_argument("--login", "--reset-login", dest="reset_login", action="store_true",
                        help="Prompt for fresh GitHub username & token and save them")
    parser.add_argument("--save-env", action="store_true",
                        help="Also save GITHUB_USERNAME and GITHUB_TOKEN into gitignored .env")
    parser.add_argument("-m", "--message", default="Update PhD & Postdoc listings",
                        help="Commit message if there are uncommitted changes")
    parser.add_argument("--no-extract", action="store_true",
                        help="Skip checking photos/ with Gemini before pushing")
    parser.add_argument("--login-only", action="store_true",
                        help="Only update saved GitHub credentials without pushing")
    args = parser.parse_args()

    # 1. Resolve credentials
    print("Checking GitHub login...", flush=True)
    username = (args.username or os.environ.get("GITHUB_USERNAME") or "").strip()
    password = (args.password or os.environ.get("GITHUB_TOKEN") or "").strip()
    should_save = bool(args.reset_login or (args.username and args.password))

    if args.reset_login:
        keychain_erase()
        if not (args.username and args.password):
            username, password = prompt_credentials(username or DEFAULT_USERNAME)
    elif not (username and password):
        kc_user, kc_pass = keychain_get()
        if kc_user and kc_pass:
            username, password = kc_user, kc_pass
        else:
            username, password = prompt_credentials(username or DEFAULT_USERNAME)
            should_save = True

    if should_save:
        stored_kc = keychain_store(username, password)
        if stored_kc:
            print(f"Saved credentials for '{username}' in macOS Keychain.", flush=True)
        if args.save_env or not stored_kc:
            save_to_dotenv(username, password)
            print("Saved credentials in local .env (gitignored).", flush=True)

    if args.login_only:
        print("Login credentials updated.", flush=True)
        return 0

    # 2. Extract any new photos if GEMINI_API_KEY is available
    if not args.no_extract:
        maybe_extract_new_photos()

    # 3. Stage & commit any local changes
    status = run_git(["status", "--porcelain"])
    if status.stdout.strip():
        print("Committing local changes...")
        run_git(["add", "-A"], check=True)
        commit_res = run_git(["commit", "-m", args.message])
        if commit_res.returncode == 0:
            print(commit_res.stdout.strip())
        elif "nothing to commit" not in (commit_res.stdout + commit_res.stderr).lower():
            print(commit_res.stderr or commit_res.stdout, file=sys.stderr)
            return commit_res.returncode

    # 4. Sync with GitHub (pull --rebase) and push; retry login once on auth failure
    for attempt in range(2):
        print(f"Syncing with GitHub as {username}...")
        pull = run_git(["pull", "--rebase", "origin", "main"], username, password)
        combined_pull = (pull.stdout + "\n" + pull.stderr).strip()
        if pull.returncode != 0:
            if "authentication failed" in combined_pull.lower() or "invalid username or token" in combined_pull.lower():
                if attempt == 0:
                    print("Saved GitHub credentials were rejected. Let's enter a fresh username & token.")
                    keychain_erase()
                    username, password = prompt_credentials(username or DEFAULT_USERNAME)
                    keychain_store(username, password)
                    continue
            print(combined_pull, file=sys.stderr)
            return pull.returncode

        push = run_git(["push", "origin", "main"], username, password)
        combined_push = (push.stdout + "\n" + push.stderr).strip()
        if push.returncode == 0:
            if combined_push:
                print(combined_push)
            print(f"\nPublished successfully! Live site (~1 min to refresh): {LIVE_URL}")
            return 0

        if ("authentication failed" in combined_push.lower() or "invalid username or token" in combined_push.lower()) and attempt == 0:
            print("Saved GitHub credentials were rejected. Let's enter a fresh username & token.")
            keychain_erase()
            username, password = prompt_credentials(username or DEFAULT_USERNAME)
            keychain_store(username, password)
            continue

        print(combined_push, file=sys.stderr)
        return push.returncode

    return 1


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""
Automatic PhD & Postdoc Ad Photo Extractor + Optional Local Server
Zero external dependencies — uses only Python 3 standard library.

Usage:
  1. Extract any new photos in photos/ into data/listings.json:
       GEMINI_API_KEY="AIza..." python3 scripts/extract_photos.py

  2. Watch photos/ folder continuously and auto-extract new photos:
       GEMINI_API_KEY="AIza..." python3 scripts/extract_photos.py --watch

  3. Run local preview & admin web server (saves uploads directly to disk):
       python3 scripts/extract_photos.py --serve --port 8080
"""

import argparse
import base64
import datetime
import difflib
import hashlib
import http.server
import json
import mimetypes
import os
import re
import socketserver
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
PHOTOS_DIR = ROOT_DIR / "photos"
DATA_FILE = ROOT_DIR / "data" / "listings.json"
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}

EXTRACTION_PROMPT = """You are an expert academic opportunity extractor.
Inspect this image (a flyer, poster, or LinkedIn/social-media screenshot of PhD program, postdoctoral, or research job ads).
An image may contain 0, 1, or multiple distinct job/program listings.
If the image is NOT a job, PhD, postdoc, fellowship, or academic program advertisement (e.g., a generic group search list or unrelated content), return {"is_ad": false, "listings": []}.

Otherwise return ONLY valid JSON with this exact schema:
{
  "is_ad": true,
  "listings": [
    {
      "title": "Program Name or Position Title",
      "institution": "University, Institute, or Company",
      "level": "PhD" | "Postdoc" | "Industry" | "Fellowship" | "Other",
      "level_detail": "Exact position level e.g. PhD Position, Postdoctoral Researcher",
      "deadline": "YYYY-MM-DD if exact date is known, otherwise exact text like 'Open until filled' or 'Rolling'",
      "department": "Department or Lab name, or empty string",
      "faculty": "Faculty or Field/Discipline, or empty string",
      "country": "Country name (use standard names like UK, USA, Germany, France, Switzerland, Netherlands, etc.)",
      "city": "City name(s), or empty string",
      "start_date": "Semester or Start date if mentioned, or empty string",
      "duration": "Duration if mentioned (e.g. 3 years, 4 years, 1 yr renewable), or empty string",
      "tuition": "Tuition coverage if mentioned, or empty string",
      "funding": "Scholarship / Funding / Salary details, or empty string",
      "language": "Working language (usually English if post is in English)",
      "supervisor": "Professor / PI / Contact person name(s), or empty string",
      "required_documents": "Application materials or instructions, or empty string",
      "email": "Contact email address if visible, or empty string",
      "url": "Full clickable URL (https://...) if visible in image, otherwise portal name or empty string",
      "notes": "Concise 1-2 sentence summary of the research project, topics, and key requirements"
    }
  ]
}
Rules:
- Never invent information not present in the image (you may infer obvious country from a well-known university city like Cambridge -> UK or Zurich -> Switzerland).
- Copy URLs and email addresses with 100% character accuracy.
- Return ONLY raw JSON without markdown fences."""


def load_dotenv() -> None:
    env_path = ROOT_DIR / ".env"
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


def now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_data() -> dict:
    if DATA_FILE.exists():
        return json.loads(DATA_FILE.read_text(encoding="utf-8"))
    return {"updated_at": now_iso(), "processed_files": {}, "listings": []}


def save_data(data: dict) -> None:
    DATA_FILE.parent.mkdir(parents=True, exist_ok=True)
    data["updated_at"] = now_iso()
    tmp = DATA_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(DATA_FILE)


def call_gemini_vision(image_bytes: bytes, mime_type: str, api_key: str, model: str) -> dict:
    url = (
        f"https://generativelanguage.googleapis.com/v1beta/models/"
        f"{urllib.parse.quote(model)}:generateContent?key={urllib.parse.quote(api_key)}"
    )
    payload = {
        "contents": [
            {
                "parts": [
                    {"text": EXTRACTION_PROMPT},
                    {
                        "inline_data": {
                            "mime_type": mime_type,
                            "data": base64.b64encode(image_bytes).decode("ascii"),
                        }
                    },
                ]
            }
        ],
        "generationConfig": {
            "temperature": 0.1,
            "responseMimeType": "application/json",
        },
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Gemini API HTTP {e.code}: {err_body[:300]}") from e

    raw_text = (
        body.get("candidates", [{}])[0]
        .get("content", {})
        .get("parts", [{}])[0]
        .get("text", "")
    )
    cleaned = re.sub(r"^```json\s*|\s*```$", "", raw_text.strip(), flags=re.IGNORECASE)
    return json.loads(cleaned)


def is_duplicate_listing(candidate: dict, existing_listings: list) -> bool:
    cand_key = f"{candidate.get('title', '')} {candidate.get('institution', '')}".lower().strip()
    cand_url = (candidate.get("url") or "").strip().lower()
    if not cand_key:
        return False

    for ex in existing_listings:
        ex_url = (ex.get("url") or "").strip().lower()
        if cand_url and cand_url.startswith("http") and cand_url == ex_url:
            return True
        ex_key = f"{ex.get('title', '')} {ex.get('institution', '')}".lower().strip()
        ratio = difflib.SequenceMatcher(None, cand_key, ex_key).ratio()
        if ratio >= 0.84:
            return True
    return False


def make_listing_record(raw: dict, rel_photo_path: str) -> dict:
    slug = re.sub(r"[^a-z0-9]+", "-", f"{raw.get('institution', '')}-{raw.get('title', '')}".lower()).strip("-")[:40]
    short_hash = hashlib.md5(f"{slug}-{time.time()}-{rel_photo_path}".encode()).hexdigest()[:6]
    return {
        "id": f"{slug or 'listing'}-{short_hash}",
        "title": str(raw.get("title") or "").strip(),
        "institution": str(raw.get("institution") or "").strip(),
        "level": str(raw.get("level") or "PhD").strip(),
        "level_detail": str(raw.get("level_detail") or raw.get("level") or "PhD").strip(),
        "deadline": str(raw.get("deadline") or "").strip(),
        "department": str(raw.get("department") or "").strip(),
        "faculty": str(raw.get("faculty") or "").strip(),
        "country": str(raw.get("country") or "").strip(),
        "city": str(raw.get("city") or "").strip(),
        "start_date": str(raw.get("start_date") or "").strip(),
        "duration": str(raw.get("duration") or "").strip(),
        "tuition": str(raw.get("tuition") or "").strip(),
        "funding": str(raw.get("funding") or "").strip(),
        "language": str(raw.get("language") or "English").strip(),
        "supervisor": str(raw.get("supervisor") or "").strip(),
        "required_documents": str(raw.get("required_documents") or "").strip(),
        "email": str(raw.get("email") or "").strip(),
        "url": str(raw.get("url") or "").strip(),
        "notes": str(raw.get("notes") or "").strip(),
        "source_photo": rel_photo_path,
        "added_at": now_iso(),
    }


def scan_and_extract(dry_run: bool = False) -> int:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash").strip() or "gemini-2.5-flash"

    PHOTOS_DIR.mkdir(parents=True, exist_ok=True)
    data = load_data()
    processed = data.setdefault("processed_files", {})
    known_hashes = set(processed.values())
    listings = data.setdefault("listings", [])

    candidates = sorted(
        p for p in PHOTOS_DIR.iterdir()
        if p.is_file() and p.suffix.lower() in IMAGE_EXTS and not p.name.startswith(".")
    )

    new_photos = []
    for p in candidates:
        rel = f"photos/{p.name}"
        file_hash = sha256_bytes(p.read_bytes())
        if rel in processed or file_hash in known_hashes:
            if rel not in processed:
                processed[rel] = file_hash
            continue
        new_photos.append((p, rel, file_hash))

    if not new_photos:
        print("No new photos to process.")
        return 0

    if not api_key:
        print("ERROR: GEMINI_API_KEY is not set. Get a free key at https://aistudio.google.com/apikey", file=sys.stderr)
        return 1

    print(f"Found {len(new_photos)} new photo(s). Extracting with {model}...")
    added_total = 0

    for photo_path, rel_path, file_hash in new_photos:
        mime_type = mimetypes.guess_type(photo_path.name)[0] or "image/jpeg"
        print(f"  -> Reading {photo_path.name} ...", flush=True)
        try:
            result = call_gemini_vision(photo_path.read_bytes(), mime_type, api_key, model)
        except Exception as exc:
            print(f"     [ERROR] Failed to extract {photo_path.name}: {exc}", file=sys.stderr)
            continue

        processed[rel_path] = file_hash
        known_hashes.add(file_hash)

        if not result.get("is_ad") or not result.get("listings"):
            print(f"     Skipped (not a PhD/Postdoc ad).")
            continue

        for raw in result["listings"]:
            if is_duplicate_listing(raw, listings):
                print(f"     Duplicate skipped: {raw.get('title')} ({raw.get('institution')})")
                continue
            record = make_listing_record(raw, rel_path)
            listings.insert(0, record)
            added_total += 1
            print(f"     + Added: {record['title']} @ {record['institution']}")

        # Respect free-tier rate limits gently when processing batches
        time.sleep(1.5)

    if not dry_run:
        save_data(data)
        print(f"Done! Added {added_total} new listing(s) to {DATA_FILE.relative_to(ROOT_DIR)}.")
    else:
        print(f"Dry run complete. Would have added {added_total} listing(s).")
    return 0


def run_local_server(port: int) -> None:
    os.chdir(ROOT_DIR)
    PHOTOS_DIR.mkdir(parents=True, exist_ok=True)

    class BoardHandler(http.server.SimpleHTTPRequestHandler):
        def _send_json(self, payload: dict, status: int = 200) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path.split("?")[0] == "/api/status":
                self._send_json({
                    "local": True,
                    "has_gemini_key": bool(os.environ.get("GEMINI_API_KEY", "").strip()),
                })
                return
            super().do_GET()

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length)
            try:
                body = json.loads(raw_body.decode("utf-8"))
            except Exception:
                self._send_json({"error": "Invalid JSON"}, status=400)
                return

            if self.path == "/api/extract":
                api_key = os.environ.get("GEMINI_API_KEY", "").strip()
                model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash").strip() or "gemini-2.5-flash"
                if not api_key:
                    self._send_json({"error": "GEMINI_API_KEY not set in local environment"}, status=400)
                    return
                try:
                    img_bytes = base64.b64decode(body["base64"])
                    result = call_gemini_vision(img_bytes, body.get("mime_type", "image/jpeg"), api_key, model)
                    self._send_json(result)
                except Exception as exc:
                    self._send_json({"error": str(exc)}, status=500)
                return

            if self.path == "/api/publish":
                items = body.get("items") or []
                data = load_data()
                processed = data.setdefault("processed_files", {})
                listings = data.setdefault("listings", [])
                saved_count = 0

                for item in items:
                    safe_name = Path(item.get("fileName", "ad_photo.jpg")).name
                    b64 = item.get("base64", "")
                    if safe_name and b64:
                        img_bytes = base64.b64decode(b64)
                        dest = PHOTOS_DIR / safe_name
                        dest.write_bytes(img_bytes)
                        processed[f"photos/{safe_name}"] = sha256_bytes(img_bytes)

                    rec = item.get("record")
                    if rec:
                        listings.insert(0, rec)
                        saved_count += 1

                save_data(data)
                self._send_json({"ok": True, "added": saved_count})
                return

            self._send_json({"error": "Not found"}, status=404)

    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", port), BoardHandler) as httpd:
        print(f"PhD & Postdoc Board running at http://localhost:{port}")
        print("Press Ctrl+C to stop.")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nServer stopped.")


def main() -> int:
    load_dotenv()
    parser = argparse.ArgumentParser(description="Extract PhD/Postdoc ad photos into data/listings.json")
    parser.add_argument("--dry-run", action="store_true", help="Test extraction without modifying data/listings.json")
    parser.add_argument("--watch", action="store_true", help="Continuously watch photos/ folder for new images")
    parser.add_argument("--serve", action="store_true", help="Start local web server with direct save support")
    parser.add_argument("--port", type=int, default=8080, help="Port for --serve (default: 8080)")
    args = parser.parse_args()

    if args.serve:
        run_local_server(args.port)
        return 0

    if args.watch:
        print(f"Watching {PHOTOS_DIR} for new ad photos (Ctrl+C to stop)...")
        try:
            while True:
                scan_and_extract(dry_run=args.dry_run)
                time.sleep(5)
        except KeyboardInterrupt:
            print("\nStopped watching.")
            return 0

    return scan_and_extract(dry_run=args.dry_run)


if __name__ == "__main__":
    sys.exit(main())

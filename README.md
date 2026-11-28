# PhD & Postdoc Opportunities Board

A free, lightweight webpage that displays curated PhD programs, postdoctoral positions, and research openings — and **automatically reads new ad photos/screenshots with Google Gemini AI** to add them to the webpage.

## What's Included

- **Public Webpage (`index.html`, `styles.css`, `app.js`)**: Instant search, filters by level (PhD / Postdoc / Industry), country, and deadline status, Card & Table views, original flyer photo preview, and one-click CSV/Excel export.
- **Built-in Admin Uploader**: Click **Add Ad Photo** right on the webpage to drag & drop screenshots or posters, review/edit the AI-extracted fields, and publish directly to GitHub (or save locally).
- **Automatic Folder Pipeline (`.github/workflows/auto-extract.yml` + `scripts/extract_photos.py`)**: Drop any new photo into `photos/` on GitHub -> GitHub Actions automatically extracts the details with Gemini's free tier and updates `data/listings.json` -> your live webpage refreshes automatically.
- **Zero Dependencies**: `scripts/extract_photos.py` uses only Python 3's standard library — nothing to `pip install`.

---

## Step 1: Get a Free Google Gemini API Key (2 minutes)

1. Open [Google AI Studio — API Keys](https://aistudio.google.com/apikey) and sign in with your Google account.
2. Click **Create API Key** (the free tier requires **no credit card** and includes generous daily vision requests for `gemini-2.5-flash`).
3. Copy the key (`AIzaSy...`).

---

## Step 2: Publish Online for Free on GitHub Pages (5 minutes)

1. Create a new **public** repository on [GitHub](https://github.com/new), e.g. `phd-postdoc-board`.
2. Push this `phd-postdoc-board` folder to GitHub:
   ```bash
   cd "phd-postdoc-board"
   git init
   git add .
   git commit -m "Initial PhD & Postdoc board"
   git branch -M main
   git remote add origin https://github.com/<YOUR-USERNAME>/phd-postdoc-board.git
   git push -u origin main
   ```
3. Turn on **GitHub Pages** (free hosting):
   - Go to your repository **Settings → Pages**.
   - Under **Build and deployment → Source**, choose **Deploy from a branch**.
   - Select branch **`main`** and folder **`/ (root)`**, then click **Save**.
   - Within ~1 minute, your public webpage is live at:
     `https://<YOUR-USERNAME>.github.io/phd-postdoc-board/`
4. Turn on **Automatic Photo Extraction**:
   - Go to **Settings → Secrets and variables → Actions → New repository secret**.
   - Name: `GEMINI_API_KEY`
   - Secret: paste your free Gemini API key, then click **Add secret**.

---

## How to Add New PhD / Postdoc Ad Photos

You have **three easy ways** to add new ads — pick whichever is most convenient at the moment!

### Method A: Drop Photos in `photos/` on GitHub (100% Automatic)
1. Open your GitHub repository on your laptop or phone → click the `photos` folder.
2. Click **Add file → Upload files**, drag in one or more ad screenshots/flyers, and click **Commit changes**.
3. GitHub Actions automatically detects the new photo(s), extracts all structured fields with Gemini Vision, skips duplicates/non-ads, updates `data/listings.json`, and updates your public webpage within ~1 minute.

### Method B: Use the "Add Ad Photo" Button Right on the Webpage
1. Open your live webpage and click **Add Ad Photo** in the top-right corner.
2. One-time setup (saved only in your own browser, never visible to other visitors):
   - Paste your free **Gemini API Key**.
   - Enter your GitHub repo (`username/phd-postdoc-board`) and a [GitHub Fine-Grained Personal Access Token](https://github.com/settings/personal-access-tokens/new) scoped to **only that repository** with **Contents: Read and write** permission.
3. Drag & drop ad photos → click **Extract Details with AI** → review/edit any field → click **Publish to Webpage**.

### Method C: Run Locally on Your Mac
Start the built-in local server (works with zero installs):
```bash
cp .env.example .env
# Paste your GEMINI_API_KEY into .env

python3 scripts/extract_photos.py --serve --port 8080
```
Open `http://localhost:8080` in your browser. Uploading photos via **Add Ad Photo** saves directly to `photos/` and `data/listings.json` on disk.

Or auto-watch your local `photos/` folder:
```bash
python3 scripts/extract_photos.py --watch
```
Whenever you drop a new photo into `photos/`, it extracts immediately. Then `git add . && git commit -m "Add ads" && git push` to sync to your public site.

---

## Notes on Privacy & Safety
- Never commit your `.env` file (it is already in `.gitignore`).
- Keys entered in the webpage's Admin panel are stored only in **your own browser's `localStorage`** and are never sent anywhere except Google's Gemini API and GitHub's API.

(() => {
  'use strict';

  const STORAGE_KEYS = {
    geminiKey: 'phd_board_gemini_key',
    geminiModel: 'phd_board_gemini_model',
    githubRepo: 'phd_board_github_repo',
    githubToken: 'phd_board_github_token',
  };

  const EXTRACTION_PROMPT = `You are an expert academic opportunity extractor.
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
- Return ONLY raw JSON without markdown fences.`;

  const state = {
    data: { updated_at: '', processed_files: {}, listings: [] },
    filtered: [],
    levelFilter: 'all',
    countryFilter: 'all',
    statusFilter: 'all',
    sortBy: 'deadline-asc',
    searchQuery: '',
    viewMode: 'cards',
    localBackend: false,
    localHasKey: false,
    selectedFiles: [],
    drafts: [],
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg, duration = 3200) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.add('hidden'), duration);
  }

  // Date & status helpers
  function parseIsoDate(str) {
    if (!str) return null;
    const match = String(str).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function getDeadlineMeta(deadlineStr) {
    const raw = (deadlineStr || '').trim();
    if (!raw || raw.toLowerCase() === 'n/a') {
      return { status: 'open', label: 'See Portal', badgeClass: 'badge-open', sortKey: 8000000000000 };
    }
    const iso = parseIsoDate(raw);
    if (!iso) {
      return { status: 'open', label: raw, badgeClass: 'badge-open', sortKey: 7500000000000 };
    }
    const now = new Date();
    const diffDays = Math.ceil((iso - now) / (1000 * 60 * 60 * 24));
    const formatted = iso.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    if (diffDays < 0) {
      return { status: 'closed', label: `Closed · ${formatted}`, badgeClass: 'badge-closed', sortKey: 9000000000000 - iso.getTime() };
    }
    if (diffDays <= 14) {
      const tag = diffDays === 0 ? 'Today!' : `${diffDays}d left`;
      return { status: 'open', label: `${formatted} (${tag})`, badgeClass: 'badge-urgent', sortKey: iso.getTime() };
    }
    return { status: 'open', label: formatted, badgeClass: 'badge-open', sortKey: iso.getTime() };
  }

  function normalizeLevel(item) {
    const combined = `${item.level || ''} ${item.level_detail || ''} ${item.title || ''}`.toLowerCase();
    if (combined.includes('postdoc')) return 'postdoc';
    if (combined.includes('phd') || combined.includes('dphil') || combined.includes('doctoral')) return 'phd';
    return 'other';
  }

  function levelBadgeHtml(item) {
    const norm = normalizeLevel(item);
    const label = item.level_detail || item.level || (norm === 'phd' ? 'PhD' : norm === 'postdoc' ? 'Postdoc' : 'Other');
    const cls = norm === 'phd' ? 'badge-phd' : norm === 'postdoc' ? 'badge-postdoc' : 'badge-other';
    return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
  }

  function isRealUrl(str) {
    return /^https?:\/\//i.test((str || '').trim()) || /^www\./i.test((str || '').trim());
  }

  function formatHref(str) {
    const s = (str || '').trim();
    if (/^https?:\/\//i.test(s)) return s;
    if (/^www\./i.test(s)) return `https://${s}`;
    return '';
  }

  // Load initial data & probe optional local server
  async function init() {
    loadSavedSettings();
    bindEvents();
    await Promise.all([loadListings(), probeLocalServer()]);
  }

  async function loadListings() {
    try {
      const resp = await fetch(`data/listings.json?t=${Date.now()}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      state.data = {
        updated_at: json.updated_at || '',
        processed_files: json.processed_files || {},
        listings: Array.isArray(json.listings) ? json.listings : [],
      };
      populateCountryFilter();
      updateStats();
      applyFiltersAndRender();
      $('lastUpdated').textContent = state.data.updated_at
        ? new Date(state.data.updated_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })
        : 'Today';
    } catch (err) {
      console.error('Failed to load listings.json:', err);
      $('listingsContainer').innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <h3>Could not load <code>data/listings.json</code></h3>
          <p>If you opened <code>index.html</code> directly as a <code>file://</code> URL, run <code>python3 scripts/extract_photos.py --serve</code> or host it on GitHub Pages.</p>
        </div>`;
    }
  }

  async function probeLocalServer() {
    try {
      const resp = await fetch('/api/status');
      if (resp.ok) {
        const info = await resp.json();
        if (info && info.local) {
          state.localBackend = true;
          state.localHasKey = Boolean(info.has_gemini_key);
          $('localModeBadge').classList.remove('hidden');
          $('githubRepoField').classList.add('hidden');
          $('githubTokenField').classList.add('hidden');
          updateConnectionStatus();
        }
      }
    } catch {
      // Running on static host (e.g. GitHub Pages) — totally normal!
    }
  }

  function populateCountryFilter() {
    const select = $('countryFilter');
    const prev = select.value;
    const countrySet = new Set();
    state.data.listings.forEach((item) => {
      if (!item.country) return;
      item.country.split(/,| and /i).forEach((part) => {
        const c = part.trim();
        if (c && c.toLowerCase() !== 'n/a') countrySet.add(c);
      });
    });
    const sorted = Array.from(countrySet).sort((a, b) => a.localeCompare(b));
    select.innerHTML = '<option value="all">All Countries</option>' +
      sorted.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    if (sorted.includes(prev)) select.value = prev;
  }

  function updateStats() {
    const list = state.data.listings;
    let openCount = 0;
    let phdCount = 0;
    let postdocCount = 0;
    const countries = new Set();

    list.forEach((item) => {
      if (getDeadlineMeta(item.deadline).status === 'open') openCount++;
      const norm = normalizeLevel(item);
      if (norm === 'phd') phdCount++;
      if (norm === 'postdoc') postdocCount++;
      if (item.country) {
        item.country.split(/,| and /i).forEach((c) => {
          const clean = c.trim();
          if (clean && clean.toLowerCase() !== 'n/a') countries.add(clean);
        });
      }
    });

    $('statTotal').textContent = list.length;
    $('statOpen').textContent = openCount;
    $('statPhd').textContent = phdCount;
    $('statPostdoc').textContent = postdocCount;
    $('statCountries').textContent = countries.size;
  }

  function applyFiltersAndRender() {
    const q = state.searchQuery.trim().toLowerCase();

    let items = state.data.listings.filter((item) => {
      if (state.levelFilter !== 'all' && normalizeLevel(item) !== state.levelFilter) return false;
      if (state.countryFilter !== 'all') {
        const parts = (item.country || '').split(/,| and /i).map((s) => s.trim().toLowerCase());
        if (!parts.includes(state.countryFilter.toLowerCase())) return false;
      }
      if (state.statusFilter !== 'all') {
        const meta = getDeadlineMeta(item.deadline);
        if (state.statusFilter === 'open' && meta.status !== 'open') return false;
        if (state.statusFilter === 'closed' && meta.status !== 'closed') return false;
      }
      if (q) {
        const haystack = [
          item.title, item.institution, item.department, item.faculty,
          item.level, item.level_detail, item.country, item.city,
          item.funding, item.supervisor, item.notes, item.deadline,
        ].join(' ').toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    items.sort((a, b) => {
      if (state.sortBy === 'deadline-asc') {
        return getDeadlineMeta(a.deadline).sortKey - getDeadlineMeta(b.deadline).sortKey;
      }
      if (state.sortBy === 'newest') {
        return String(b.added_at || '').localeCompare(String(a.added_at || ''));
      }
      if (state.sortBy === 'institution') {
        return (a.institution || '').localeCompare(b.institution || '');
      }
      return (a.title || '').localeCompare(b.title || '');
    });

    state.filtered = items;
    $('resultsCount').textContent = `Showing ${items.length} of ${state.data.listings.length}`;

    if (items.length === 0) {
      $('listingsContainer').classList.add('hidden');
      $('tableContainer').classList.add('hidden');
      $('emptyState').classList.remove('hidden');
      return;
    }

    $('emptyState').classList.add('hidden');
    if (state.viewMode === 'cards') {
      $('listingsContainer').classList.remove('hidden');
      $('tableContainer').classList.add('hidden');
      renderCards(items);
    } else {
      $('listingsContainer').classList.add('hidden');
      $('tableContainer').classList.remove('hidden');
      renderTable(items);
    }
  }

  function renderCards(items) {
    $('listingsContainer').innerHTML = items.map((item) => {
      const dm = getDeadlineMeta(item.deadline);
      const loc = [item.city, item.country].filter((x) => x && x !== 'N/A').join(', ');
      const funding = item.funding && item.funding !== 'N/A' ? item.funding : '';
      const pi = item.supervisor && item.supervisor !== 'N/A' ? item.supervisor : '';
      const hasPhoto = Boolean(item.source_photo);

      return `
        <article class="listing-card ${dm.status === 'closed' ? 'is-closed' : ''}" data-id="${escapeHtml(item.id)}" tabindex="0">
          <div class="card-top">
            <div class="badge-row">
              ${levelBadgeHtml(item)}
              <span class="badge ${dm.badgeClass}">${escapeHtml(dm.label)}</span>
              ${hasPhoto ? '<span class="badge badge-photo" title="Original ad photo attached">📷 Flyer</span>' : ''}
            </div>
          </div>
          <h3 class="card-title">${escapeHtml(item.title)}</h3>
          <p class="card-school">${escapeHtml(item.institution)}</p>
          <div class="card-meta">
            ${loc ? `<span class="meta-item">📍 ${escapeHtml(loc)}</span>` : ''}
            ${funding ? `<span class="meta-item">💰 ${escapeHtml(funding)}</span>` : ''}
            ${item.duration && item.duration !== 'N/A' ? `<span class="meta-item">⏱ ${escapeHtml(item.duration)}</span>` : ''}
          </div>
          ${item.notes ? `<p class="card-notes">${escapeHtml(item.notes)}</p>` : ''}
          <div class="card-footer">
            <span class="card-pi">${pi ? `PI: ${escapeHtml(pi)}` : (item.department && item.department !== 'N/A' ? escapeHtml(item.department) : '')}</span>
            <span class="card-link-hint">Details →</span>
          </div>
        </article>`;
    }).join('');
  }

  function renderTable(items) {
    $('tableBody').innerHTML = items.map((item) => {
      const dm = getDeadlineMeta(item.deadline);
      const loc = [item.city, item.country].filter((x) => x && x !== 'N/A').join(', ') || '—';
      const urlHref = formatHref(item.url);

      return `
        <tr class="${dm.status === 'closed' ? 'is-closed' : ''}" data-id="${escapeHtml(item.id)}">
          <td>
            <div class="table-title">${escapeHtml(item.title)}</div>
            ${item.department && item.department !== 'N/A' ? `<div style="font-size:0.78rem;color:var(--text-muted)">${escapeHtml(item.department)}</div>` : ''}
          </td>
          <td>${levelBadgeHtml(item)}</td>
          <td>${escapeHtml(item.institution)}</td>
          <td>${escapeHtml(loc)}</td>
          <td><span class="badge ${dm.badgeClass}">${escapeHtml(dm.label)}</span></td>
          <td>${escapeHtml(item.funding && item.funding !== 'N/A' ? item.funding : '—')}</td>
          <td>${escapeHtml(item.supervisor && item.supervisor !== 'N/A' ? item.supervisor : '—')}</td>
          <td>
            ${urlHref
              ? `<a href="${escapeHtml(urlHref)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" onclick="event.stopPropagation()">Apply ↗</a>`
              : `<button class="btn btn-ghost btn-sm" type="button">View</button>`}
          </td>
        </tr>`;
    }).join('');
  }

  // Detail Modal
  function openDetailModal(id) {
    const item = state.data.listings.find((x) => x.id === id);
    if (!item) return;

    const dm = getDeadlineMeta(item.deadline);
    $('detailBadges').innerHTML = `
      ${levelBadgeHtml(item)}
      <span class="badge ${dm.badgeClass}">${escapeHtml(dm.label)}</span>
    `;
    $('detailTitle').textContent = item.title || 'Untitled Position';
    $('detailInstitution').textContent = [item.institution, item.department !== 'N/A' ? item.department : ''].filter(Boolean).join(' · ');

    const fields = [
      ['Location', [item.city, item.country].filter((x) => x && x !== 'N/A').join(', ')],
      ['Deadline', item.deadline || 'See portal'],
      ['Supervisor / PI', item.supervisor],
      ['Funding / Salary', item.funding],
      ['Start / Intake', item.start_date],
      ['Duration', item.duration],
      ['Faculty / Field', item.faculty],
      ['Language', item.language],
      ['Tuition', item.tuition],
      ['Contact Email', item.email],
    ].filter(([, val]) => val && String(val).trim() && String(val).trim().toLowerCase() !== 'n/a');

    $('detailMeta').innerHTML = fields.map(([label, val]) => `
      <div>
        <dt>${escapeHtml(label)}</dt>
        <dd>${escapeHtml(val)}</dd>
      </div>`).join('');

    $('detailNotes').textContent = item.notes || 'No additional project summary provided.';

    if (item.required_documents && item.required_documents !== 'N/A') {
      $('detailDocsWrap').classList.remove('hidden');
      $('detailDocs').textContent = item.required_documents;
    } else {
      $('detailDocsWrap').classList.add('hidden');
    }

    const actions = [];
    const href = formatHref(item.url);
    if (href) {
      actions.push(`<a class="btn btn-primary" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">Open Application Link ↗</a>`);
    } else if (item.url && item.url !== 'N/A') {
      actions.push(`<span class="btn btn-secondary" style="cursor:default">Portal: ${escapeHtml(item.url)}</span>`);
    }
    if (item.email && item.email.includes('@')) {
      actions.push(`<a class="btn btn-secondary" href="mailto:${escapeHtml(item.email)}">✉️ Email Contact</a>`);
      actions.push(`<button class="btn btn-ghost" type="button" id="copyEmailBtn" data-email="${escapeHtml(item.email)}">Copy Email</button>`);
    }
    $('detailActions').innerHTML = actions.join('');

    const copyBtn = $('copyEmailBtn');
    if (copyBtn) {
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(copyBtn.dataset.email);
        showToast(`Copied ${copyBtn.dataset.email}`);
      });
    }

    const layout = document.querySelector('.detail-layout');
    if (item.source_photo) {
      const photoPath = item.source_photo.startsWith('photos/') ? item.source_photo : `photos/${item.source_photo}`;
      $('detailPhotoCol').classList.remove('hidden');
      layout.classList.remove('no-photo');
      $('detailPhoto').src = photoPath;
      $('detailPhotoLink').href = photoPath;
    } else {
      $('detailPhotoCol').classList.add('hidden');
      layout.classList.add('no-photo');
    }

    $('detailModal').classList.remove('hidden');
  }

  // CSV Export
  function exportFilteredCsv() {
    const cols = [
      ['title', 'Program Name / Title'],
      ['institution', 'School / Institution'],
      ['level_detail', 'Degree / Position Level'],
      ['deadline', 'Application Deadline'],
      ['country', 'Country'],
      ['city', 'City'],
      ['department', 'Department'],
      ['faculty', 'Faculty / Field'],
      ['start_date', 'Semester / Start Date'],
      ['duration', 'Duration'],
      ['funding', 'Scholarship / Funding'],
      ['tuition', 'Tuition'],
      ['language', 'Language'],
      ['supervisor', 'Professor / Supervisor'],
      ['required_documents', 'Required Documents'],
      ['email', 'Contact Email'],
      ['url', 'Website / Link'],
      ['notes', 'Notes & Project Scope'],
      ['source_photo', 'Source Photo'],
    ];

    const escCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [
      cols.map(([, h]) => escCsv(h)).join(','),
      ...state.filtered.map((item) => cols.map(([k]) => escCsv(item[k] || '')).join(',')),
    ];
    const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `phd-postdoc-listings-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast(`Exported ${state.filtered.length} listings to CSV`);
  }

  // Admin Settings
  function loadSavedSettings() {
    $('geminiKeyInput').value = localStorage.getItem(STORAGE_KEYS.geminiKey) || '';
    $('geminiModelInput').value = localStorage.getItem(STORAGE_KEYS.geminiModel) || 'gemini-2.5-flash';
    $('githubRepoInput').value = localStorage.getItem(STORAGE_KEYS.githubRepo) || '';
    $('githubTokenInput').value = localStorage.getItem(STORAGE_KEYS.githubToken) || '';
    updateConnectionStatus();
  }

  function updateConnectionStatus() {
    const pill = $('connectionStatus');
    const hasGemini = Boolean($('geminiKeyInput').value.trim()) || state.localHasKey;
    const hasGithub = Boolean($('githubRepoInput').value.trim() && $('githubTokenInput').value.trim());

    if (state.localBackend && hasGemini) {
      pill.textContent = 'Ready (Local Auto-Save)';
      pill.classList.add('ready');
      $('adminSettingsBox').open = false;
    } else if (hasGemini && hasGithub) {
      pill.textContent = 'Ready (Live GitHub Publish)';
      pill.classList.add('ready');
      $('adminSettingsBox').open = false;
    } else if (hasGemini) {
      pill.textContent = 'Gemini Ready (Download JSON mode)';
      pill.classList.add('ready');
    } else {
      pill.textContent = 'Add free Gemini API key to extract';
      pill.classList.remove('ready');
    }
  }

  // File Selection & Extraction
  function handleFilesAdded(fileList) {
    const incoming = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
    if (!incoming.length) {
      showToast('Please select image files (PNG, JPG, WebP)');
      return;
    }
    state.selectedFiles = [...state.selectedFiles, ...incoming];
    renderSelectedFiles();
  }

  function renderSelectedFiles() {
    const bar = $('selectedFilesBar');
    if (!state.selectedFiles.length) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    $('selectedFilesList').innerHTML = state.selectedFiles.map((f, idx) => `
      <span class="file-chip">
        <span>${escapeHtml(f.name)}</span>
        <button type="button" data-remove-file="${idx}" aria-label="Remove file">✕</button>
      </span>`).join('');
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const base64 = result.includes(',') ? result.split(',')[1] : result;
        resolve({ base64, dataUrl: result, mimeType: file.type || 'image/jpeg' });
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function callGeminiVision(file, apiKey, model) {
    const { base64, dataUrl, mimeType } = await readFileAsBase64(file);

    // If local backend is running and user didn't enter a key in browser, delegate to local server
    if (state.localBackend && !apiKey) {
      const resp = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, mime_type: mimeType, base64 }),
      });
      if (!resp.ok) {
        const err = await resp.text();
        throw new Error(err || `Local extraction failed (${resp.status})`);
      }
      const parsed = await resp.json();
      return { parsed, base64, dataUrl, mimeType };
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const payload = {
      contents: [{
        parts: [
          { text: EXTRACTION_PROMPT },
          { inline_data: { mime_type: mimeType, data: base64 } },
        ],
      }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    };

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!resp.ok) {
      const errBody = await resp.text();
      throw new Error(`Gemini API error (${resp.status}): ${errBody.slice(0, 200)}`);
    }

    const data = await resp.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
    const parsed = JSON.parse(cleaned);
    return { parsed, base64, dataUrl, mimeType };
  }

  async function runExtraction() {
    const apiKey = $('geminiKeyInput').value.trim();
    const model = $('geminiModelInput').value.trim() || 'gemini-2.5-flash';

    if (!apiKey && !(state.localBackend && state.localHasKey)) {
      $('adminSettingsBox').open = true;
      showToast('Please paste your free Google Gemini API key first');
      return;
    }

    const progress = $('extractProgress');
    progress.classList.remove('hidden', 'error');
    $('extractBtn').disabled = true;

    const newDrafts = [];
    let skipped = 0;

    try {
      for (let i = 0; i < state.selectedFiles.length; i++) {
        const file = state.selectedFiles[i];
        progress.textContent = `🔍 Reading photo ${i + 1} of ${state.selectedFiles.length}: ${file.name}…`;

        const { parsed, base64, dataUrl, mimeType } = await callGeminiVision(file, apiKey, model);
        if (!parsed.is_ad || !Array.isArray(parsed.listings) || parsed.listings.length === 0) {
          skipped++;
          continue;
        }

        const safeName = sanitizeFilename(file.name);
        parsed.listings.forEach((item) => {
          newDrafts.push({
            ...item,
            _fileName: safeName,
            _base64: base64,
            _dataUrl: dataUrl,
            _mimeType: mimeType,
          });
        });
      }

      state.drafts = [...state.drafts, ...newDrafts];
      state.selectedFiles = [];
      renderSelectedFiles();
      renderDrafts();

      if (newDrafts.length > 0) {
        progress.textContent = `✅ Extracted ${newDrafts.length} listing(s)` + (skipped ? ` (${skipped} non-ad photo skipped)` : '') + '. Review below and click Publish!';
      } else {
        progress.textContent = 'No PhD or Postdoc advertisements were detected in the selected photo(s).';
      }
    } catch (err) {
      progress.classList.add('error');
      progress.textContent = `Extraction error: ${err.message}`;
    } finally {
      $('extractBtn').disabled = false;
    }
  }

  function sanitizeFilename(name) {
    const ext = (name.match(/\.([a-zA-Z0-9]+)$/)?.[1] || 'jpg').toLowerCase();
    const base = name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50) || 'ad_photo';
    const stamp = Date.now().toString(36).slice(-4);
    return `${base}_${stamp}.${ext}`;
  }

  function renderDrafts() {
    const section = $('draftsSection');
    if (!state.drafts.length) {
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');
    $('draftsCount').textContent = state.drafts.length;

    $('draftsList').innerHTML = state.drafts.map((d, idx) => `
      <div class="draft-card" data-draft-idx="${idx}">
        <div class="draft-card-head">
          <div class="draft-thumb-wrap">
            <img class="draft-thumb" src="${d._dataUrl}" alt="Ad preview" />
            <div>
              <strong>Listing #${idx + 1}</strong>
              <div style="font-size:0.78rem;color:var(--text-muted)">Photo: ${escapeHtml(d._fileName)}</div>
            </div>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" data-remove-draft="${idx}">Remove</button>
        </div>
        <div class="draft-grid">
          <div class="field span-2">
            <label>Program Name / Position Title</label>
            <input data-field="title" value="${escapeHtml(d.title || '')}" />
          </div>
          <div class="field">
            <label>Level</label>
            <select data-field="level">
              <option value="PhD" ${normalizeLevel(d) === 'phd' ? 'selected' : ''}>PhD</option>
              <option value="Postdoc" ${normalizeLevel(d) === 'postdoc' ? 'selected' : ''}>Postdoc</option>
              <option value="Industry" ${d.level === 'Industry' ? 'selected' : ''}>Industry</option>
              <option value="Fellowship" ${d.level === 'Fellowship' ? 'selected' : ''}>Fellowship</option>
              <option value="Other" ${d.level === 'Other' ? 'selected' : ''}>Other</option>
            </select>
          </div>
          <div class="field">
            <label>Institution</label>
            <input data-field="institution" value="${escapeHtml(d.institution || '')}" />
          </div>
          <div class="field">
            <label>Deadline (YYYY-MM-DD or text)</label>
            <input data-field="deadline" value="${escapeHtml(d.deadline || '')}" />
          </div>
          <div class="field">
            <label>Position Label</label>
            <input data-field="level_detail" value="${escapeHtml(d.level_detail || d.level || '')}" />
          </div>
          <div class="field">
            <label>Country</label>
            <input data-field="country" value="${escapeHtml(d.country || '')}" />
          </div>
          <div class="field">
            <label>City</label>
            <input data-field="city" value="${escapeHtml(d.city || '')}" />
          </div>
          <div class="field">
            <label>Supervisor / PI</label>
            <input data-field="supervisor" value="${escapeHtml(d.supervisor || '')}" />
          </div>
          <div class="field">
            <label>Department</label>
            <input data-field="department" value="${escapeHtml(d.department || '')}" />
          </div>
          <div class="field">
            <label>Funding / Scholarship</label>
            <input data-field="funding" value="${escapeHtml(d.funding || '')}" />
          </div>
          <div class="field">
            <label>Duration</label>
            <input data-field="duration" value="${escapeHtml(d.duration || '')}" />
          </div>
          <div class="field">
            <label>Application Link (URL)</label>
            <input data-field="url" value="${escapeHtml(d.url || '')}" />
          </div>
          <div class="field">
            <label>Contact Email</label>
            <input data-field="email" value="${escapeHtml(d.email || '')}" />
          </div>
          <div class="field">
            <label>Start Date / Intake</label>
            <input data-field="start_date" value="${escapeHtml(d.start_date || '')}" />
          </div>
          <div class="field span-3">
            <label>Project Scope &amp; Notes</label>
            <textarea data-field="notes" rows="2">${escapeHtml(d.notes || '')}</textarea>
          </div>
        </div>
      </div>`).join('');
  }

  function collectDraftRecords() {
    const cards = Array.from(document.querySelectorAll('.draft-card'));
    const nowIso = new Date().toISOString();
    return cards.map((card) => {
      const idx = Number(card.dataset.draftIdx);
      const orig = state.drafts[idx];
      const rec = {
        id: `post-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        title: '',
        institution: '',
        level: 'PhD',
        level_detail: '',
        deadline: '',
        department: '',
        faculty: orig.faculty || '',
        country: '',
        city: '',
        start_date: '',
        duration: '',
        tuition: orig.tuition || '',
        funding: '',
        language: orig.language || 'English',
        supervisor: '',
        required_documents: orig.required_documents || '',
        email: '',
        url: '',
        notes: '',
        source_photo: `photos/${orig._fileName}`,
        added_at: nowIso,
      };
      card.querySelectorAll('[data-field]').forEach((el) => {
        rec[el.dataset.field] = el.value.trim();
      });
      return { record: rec, fileName: orig._fileName, base64: orig._base64 };
    });
  }

  async function publishDrafts() {
    const items = collectDraftRecords();
    if (!items.length) return;

    const statusEl = $('publishStatus');
    statusEl.classList.remove('hidden', 'error');
    $('publishBtn').disabled = true;

    try {
      if (state.localBackend) {
        statusEl.textContent = 'Saving photos and updating data/listings.json locally…';
        const resp = await fetch('/api/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items }),
        });
        if (!resp.ok) throw new Error(await resp.text());
        await loadListings();
        statusEl.textContent = `✅ Added ${items.length} listing(s) locally! The webpage is updated right now.`;
        state.drafts = [];
        renderDrafts();
        showToast(`Published ${items.length} new listing(s)!`);
        return;
      }

      const repo = $('githubRepoInput').value.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/$/, '');
      const token = $('githubTokenInput').value.trim();

      if (!repo || !token) {
        // Update live preview in browser + let user download JSON
        const merged = mergeIntoData(items.map((x) => x.record));
        state.data = merged;
        populateCountryFilter();
        updateStats();
        applyFiltersAndRender();
        statusEl.textContent = 'Added to your live preview! To make it permanent for all visitors, either enter your GitHub Repo + Token above or click "Download Updated listings.json" and commit it to GitHub.';
        return;
      }

      statusEl.textContent = 'Uploading ad photo(s) to GitHub…';
      const uploadedPhotos = new Set();
      for (const item of items) {
        if (uploadedPhotos.has(item.fileName)) continue;
        await githubPutFile(repo, token, `photos/${item.fileName}`, item.base64, `Add ad photo ${item.fileName}`, true);
        uploadedPhotos.add(item.fileName);
      }

      statusEl.textContent = 'Updating data/listings.json on GitHub…';
      const current = await githubGetFile(repo, token, 'data/listings.json');
      let latestData = state.data;
      let sha = undefined;
      if (current) {
        sha = current.sha;
        latestData = JSON.parse(decodeBase64Utf8(current.content));
      }

      const updated = mergeIntoData(items.map((x) => x.record), latestData);
      const jsonStr = JSON.stringify(updated, null, 2) + '\n';
      await githubPutFile(
        repo,
        token,
        'data/listings.json',
        encodeBase64Utf8(jsonStr),
        `Add ${items.length} PhD/Postdoc listing(s) via webpage`,
        true,
        sha,
      );

      state.data = updated;
      populateCountryFilter();
      updateStats();
      applyFiltersAndRender();
      state.drafts = [];
      renderDrafts();
      statusEl.textContent = `✅ Published ${items.length} listing(s) to GitHub (${repo})! Your public GitHub Pages site will refresh in ~30–60 seconds.`;
      showToast('Published to GitHub!');
    } catch (err) {
      statusEl.classList.add('error');
      statusEl.textContent = `Publish failed: ${err.message}`;
    } finally {
      $('publishBtn').disabled = false;
    }
  }

  function mergeIntoData(newRecords, baseData = state.data) {
    const existing = Array.isArray(baseData.listings) ? [...baseData.listings] : [];
    const merged = [...newRecords, ...existing];
    return {
      updated_at: new Date().toISOString(),
      processed_files: baseData.processed_files || {},
      listings: merged,
    };
  }

  function encodeBase64Utf8(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return btoa(bin);
  }

  function decodeBase64Utf8(b64) {
    const bin = atob(b64.replace(/\n/g, ''));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  async function githubGetFile(repo, token, path) {
    const resp = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
      },
    });
    if (resp.status === 404) return null;
    if (!resp.ok) throw new Error(`GitHub read failed (${resp.status})`);
    return resp.json();
  }

  async function githubPutFile(repo, token, path, base64Content, message, alreadyBase64 = true, sha = undefined) {
    const body = {
      message,
      content: alreadyBase64 ? base64Content : encodeBase64Utf8(base64Content),
    };
    if (sha) body.sha = sha;
    const resp = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`GitHub write failed (${resp.status}): ${errText.slice(0, 180)}`);
    }
    return resp.json();
  }

  function downloadUpdatedJson() {
    const items = collectDraftRecords();
    const updated = mergeIntoData(items.map((x) => x.record));
    const blob = new Blob([JSON.stringify(updated, null, 2) + '\n'], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'listings.json';
    a.click();
    URL.revokeObjectURL(a.href);
    showToast('Downloaded updated listings.json');
  }

  // Event Binding
  function bindEvents() {
    $('searchInput').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      applyFiltersAndRender();
    });

    $('countryFilter').addEventListener('change', (e) => {
      state.countryFilter = e.target.value;
      applyFiltersAndRender();
    });

    $('statusFilter').addEventListener('change', (e) => {
      state.statusFilter = e.target.value;
      applyFiltersAndRender();
    });

    $('sortSelect').addEventListener('change', (e) => {
      state.sortBy = e.target.value;
      applyFiltersAndRender();
    });

    document.querySelectorAll('.pill[data-level]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.pill[data-level]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.levelFilter = btn.dataset.level;
        applyFiltersAndRender();
      });
    });

    $('cardViewBtn').addEventListener('click', () => {
      state.viewMode = 'cards';
      $('cardViewBtn').classList.add('active');
      $('tableViewBtn').classList.remove('active');
      applyFiltersAndRender();
    });

    $('tableViewBtn').addEventListener('click', () => {
      state.viewMode = 'table';
      $('tableViewBtn').classList.add('active');
      $('cardViewBtn').classList.remove('active');
      applyFiltersAndRender();
    });

    $('resetFiltersBtn').addEventListener('click', () => {
      state.searchQuery = '';
      state.levelFilter = 'all';
      state.countryFilter = 'all';
      state.statusFilter = 'all';
      $('searchInput').value = '';
      $('countryFilter').value = 'all';
      $('statusFilter').value = 'all';
      document.querySelectorAll('.pill[data-level]').forEach((b) => b.classList.toggle('active', b.dataset.level === 'all'));
      applyFiltersAndRender();
    });

    $('exportCsvBtn').addEventListener('click', exportFilteredCsv);

    // Card / Row click -> open detail modal
    $('listingsContainer').addEventListener('click', (e) => {
      const card = e.target.closest('.listing-card');
      if (card) openDetailModal(card.dataset.id);
    });
    $('listingsContainer').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const card = e.target.closest('.listing-card');
        if (card) {
          e.preventDefault();
          openDetailModal(card.dataset.id);
        }
      }
    });
    $('tableBody').addEventListener('click', (e) => {
      const row = e.target.closest('tr[data-id]');
      if (row) openDetailModal(row.dataset.id);
    });

    // Modals open / close
    $('openAdminBtn').addEventListener('click', () => {
      $('adminModal').classList.remove('hidden');
      updateConnectionStatus();
    });

    document.querySelectorAll('.close-modal').forEach((btn) => {
      btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
    });

    ['detailModal', 'adminModal'].forEach((id) => {
      $(id).addEventListener('click', (e) => {
        if (e.target === $(id)) $(id).classList.add('hidden');
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        $('detailModal').classList.add('hidden');
        $('adminModal').classList.add('hidden');
      }
    });

    // Settings
    $('saveSettingsBtn').addEventListener('click', () => {
      localStorage.setItem(STORAGE_KEYS.geminiKey, $('geminiKeyInput').value.trim());
      localStorage.setItem(STORAGE_KEYS.geminiModel, $('geminiModelInput').value.trim() || 'gemini-2.5-flash');
      localStorage.setItem(STORAGE_KEYS.githubRepo, $('githubRepoInput').value.trim());
      localStorage.setItem(STORAGE_KEYS.githubToken, $('githubTokenInput').value.trim());
      updateConnectionStatus();
      showToast('Settings saved locally in your browser');
    });

    $('clearSettingsBtn').addEventListener('click', () => {
      Object.values(STORAGE_KEYS).forEach((k) => localStorage.removeItem(k));
      loadSavedSettings();
      showToast('Saved keys cleared');
    });

    // Drag & Drop Upload
    const dropZone = $('dropZone');
    const fileInput = $('photoFileInput');
    dropZone.addEventListener('click', () => fileInput.click());
    dropZone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });
    fileInput.addEventListener('change', (e) => {
      handleFilesAdded(e.target.files);
      fileInput.value = '';
    });
    ['dragenter', 'dragover'].forEach((evt) => {
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropZone.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropZone.classList.remove('drag-over');
      });
    });
    dropZone.addEventListener('drop', (e) => handleFilesAdded(e.dataTransfer.files));

    $('selectedFilesList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove-file]');
      if (!btn) return;
      state.selectedFiles.splice(Number(btn.dataset.removeFile), 1);
      renderSelectedFiles();
    });

    $('extractBtn').addEventListener('click', runExtraction);

    $('draftsList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove-draft]');
      if (!btn) return;
      state.drafts.splice(Number(btn.dataset.removeDraft), 1);
      renderDrafts();
    });

    $('publishBtn').addEventListener('click', publishDrafts);
    $('downloadJsonBtn').addEventListener('click', downloadUpdatedJson);
    $('discardDraftsBtn').addEventListener('click', () => {
      state.drafts = [];
      renderDrafts();
      $('publishStatus').classList.add('hidden');
      $('extractProgress').classList.add('hidden');
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();

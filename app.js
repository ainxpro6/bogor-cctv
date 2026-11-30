/**
 * BSW KOTA BOGOR CCTV - COMMAND CENTER SPA LOGIC
 * High-performance streaming interface with HLS.js, Surveillance Matrix,
 * Snapshot Capture, Filter/Search, and Watchlist.
 */

(function () {
  'use strict';

  const MAX_CARD_PLAYERS = 4;
  const MAX_HLS_RETRIES = 3;
  const SEARCH_DEBOUNCE_MS = 150;

  // --- SAFE STORAGE & SANITIZATION HELPERS ---
  function loadJsonStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch (err) {
      console.warn(`Failed parsing localStorage key "${key}":`, err);
      return fallback;
    }
  }

  function saveJsonStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      console.warn(`Failed saving localStorage key "${key}":`, err);
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const parsed = new URL(url, window.location.href);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch (e) {
      return '';
    }
    return '';
  }

  function sanitizeM3uAttr(value) {
    return String(value ?? '')
      .replace(/"/g, "'")
      .replace(/[\r\n]+/g, ' ')
      .trim();
  }

  function escapeCsvCell(value) {
    let str = String(value ?? '');
    if (/^[=+\-@]/.test(str)) {
      str = "'" + str;
    }
    return `"${str.replace(/"/g, '""')}"`;
  }

  const savedFavs = loadJsonStorage('bogor_cctv_favs', []);
  const savedMatrixIds = loadJsonStorage('bogor_cctv_matrix_ids', null);
  const savedMatrixSize = loadJsonStorage('bogor_cctv_matrix_size', 4);
  const savedDensity = (() => {
    try {
      return localStorage.getItem('bogor_cctv_density');
    } catch {
      return null;
    }
  })();

  // --- APP STATE ---
  const state = {
    allCameras: [],
    filteredCameras: [],
    metadata: {},
    favorites: new Set(Array.isArray(savedFavs) ? savedFavs : []),
    activeTab: 'grid', // 'grid' | 'matrix' | 'favorites' | 'm3u'
    activeCategory: 'ALL',
    statusFilter: 'all', // 'all' | 'online' | 'standby'
    searchQuery: '',
    sortBy: 'id-asc',
    gridDensity: savedDensity || (window.innerWidth <= 640 ? 'cols-1' : 'cols-3'),
    matrixSize: savedMatrixSize === 9 ? 9 : 4,
    matrixCamIds:
      Array.isArray(savedMatrixIds) && savedMatrixIds.length > 0
        ? savedMatrixIds
        : [79, 76, 75, 122],
    activeHlsPlayers: new Map(), // cardId -> { destroy }
    matrixHlsPlayers: new Map(), // slotIndex -> { destroy }
    cinemaHls: null,
    currentCinemaCam: null,
    lastFocusedElement: null,
    searchDebounceTimer: null,
  };

  // --- DOM ELEMENTS ---
  const el = {
    clockTime: document.getElementById('clockTime'),
    clockDate: document.getElementById('clockDate'),
    onlineCount: document.getElementById('onlineCount'),
    totalCount: document.getElementById('totalCount'),
    activeViewCount: document.getElementById('activeViewCount'),
    lastScrapedInfo: document.getElementById('lastScrapedInfo'),
    m3uCameraCount: document.getElementById('m3uCameraCount'),
    footerCameraCount: document.getElementById('footerCameraCount'),
    filterSection: document.getElementById('filterSection'),
    densityControls: document.getElementById('densityControls'),
    searchInput: document.getElementById('searchInput'),
    searchClearBtn: document.getElementById('searchClearBtn'),
    statusSelect: document.getElementById('statusSelect'),
    sortSelect: document.getElementById('sortSelect'),
    categoryPills: document.getElementById('categoryPills'),
    cctvGrid: document.getElementById('cctvGrid'),
    gridContainer: document.getElementById('gridContainer'),
    matrixContainer: document.getElementById('matrixContainer'),
    matrixGrid: document.getElementById('matrixGrid'),
    matrixLayoutSelect: document.getElementById('matrixLayoutSelect'),
    matrixPresetSelect: document.getElementById('matrixPresetSelect'),
    btnRefreshMatrix: document.getElementById('btnRefreshMatrix'),
    m3uViewContainer: document.getElementById('m3uViewContainer'),
    densityBtns: document.querySelectorAll('.density-btn'),
    tabBtns: document.querySelectorAll('.tab-btn'),
    resultsCounter: document.getElementById('resultsCounter'),
    // Cinema Modal
    cinemaModal: document.getElementById('cinemaModal'),
    cinemaVideo: document.getElementById('cinemaVideo'),
    cinemaTitle: document.getElementById('cinemaTitle'),
    cinemaId: document.getElementById('cinemaId'),
    cinemaCategory: document.getElementById('cinemaCategory'),
    cinemaBswLink: document.getElementById('cinemaBswLink'),
    cinemaCloseBtn: document.getElementById('cinemaCloseBtn'),
    cinemaPlayBtn: document.getElementById('cinemaPlayBtn'),
    cinemaMuteBtn: document.getElementById('cinemaMuteBtn'),
    cinemaPipBtn: document.getElementById('cinemaPipBtn'),
    cinemaSnapshotBtn: document.getElementById('cinemaSnapshotBtn'),
    cinemaFullscreenBtn: document.getElementById('cinemaFullscreenBtn'),
    cinemaPrevBtn: document.getElementById('cinemaPrevBtn'),
    cinemaNextBtn: document.getElementById('cinemaNextBtn'),
    cinemaStatusPill: document.getElementById('cinemaStatusPill'),
    cinemaResolution: document.getElementById('cinemaResolution'),
    toastContainer: document.getElementById('toastContainer'),
    btnBackToTop: document.getElementById('btnBackToTop'),
    btnDownloadM3u: document.getElementById('btnDownloadM3u'),
    btnDownloadJson: document.getElementById('btnDownloadJson'),
    btnDownloadCsv: document.getElementById('btnDownloadCsv'),
  };

  // --- INITIALIZATION ---
  async function initApp() {
    startClock();
    setupEventListeners();
    applyGridDensity(state.gridDensity);

    if (el.matrixLayoutSelect) {
      el.matrixLayoutSelect.value = String(state.matrixSize);
    }

    try {
      if (
        window.BOGOR_CCTV_DATA &&
        Array.isArray(window.BOGOR_CCTV_DATA.cameras) &&
        window.BOGOR_CCTV_DATA.cameras.length > 0
      ) {
        state.metadata = window.BOGOR_CCTV_DATA;
        state.allCameras = window.BOGOR_CCTV_DATA.cameras;
      } else {
        const res = await fetch('cctv_bogor.json');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        state.metadata = data;
        state.allCameras = Array.isArray(data.cameras) ? data.cameras : [];
      }
    } catch (err) {
      console.warn('Fallback loading error:', err);
      showToast('Gagal memuat katalog CCTV (cctv_bogor.json).', 'error');
    }

    updateHeaderStats();
    buildCategoryPills();
    switchTab(state.activeTab);
  }

  // --- CLOCK & TELEMETRY ---
  function startClock() {
    function tick() {
      const now = new Date();
      const optionsTime = {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        timeZone: 'Asia/Jakarta',
      };
      const optionsDate = {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'Asia/Jakarta',
      };

      if (el.clockTime) {
        el.clockTime.textContent = now.toLocaleTimeString('id-ID', optionsTime) + ' WIB';
      }
      if (el.clockDate) {
        el.clockDate.textContent = now.toLocaleDateString('id-ID', optionsDate);
      }
    }
    tick();
    setInterval(tick, 1000);
  }

  function updateHeaderStats() {
    const total = state.allCameras.length;
    const online = state.allCameras.filter((c) => c.is_active).length;

    if (el.totalCount) el.totalCount.textContent = total;
    if (el.onlineCount) el.onlineCount.textContent = online;
    if (el.m3uCameraCount) el.m3uCameraCount.textContent = total;
    if (el.footerCameraCount) el.footerCameraCount.textContent = `${total} Kamera Terindeks`;
    if (el.lastScrapedInfo && state.metadata.scraped_at) {
      el.lastScrapedInfo.textContent = `Sync: ${state.metadata.scraped_at}`;
    }

    const favTabCount = document.getElementById('favTabCount');
    if (favTabCount) favTabCount.textContent = state.favorites.size;
  }

  // --- CATEGORY PILLS ---
  function buildCategoryPills() {
    if (!el.categoryPills) return;

    const catCounts = { ALL: state.allCameras.length };
    state.allCameras.forEach((c) => {
      const cat = c.category || 'Lainnya';
      catCounts[cat] = (catCounts[cat] || 0) + 1;
    });

    const categories = [
      { key: 'ALL', label: 'Semua CCTV' },
      { key: 'Bogor Tengah', label: 'Bogor Tengah' },
      { key: 'Tanah Sareal', label: 'Tanah Sareal' },
      { key: 'Bogor Timur', label: 'Bogor Timur' },
      { key: 'Bogor Utara', label: 'Bogor Utara' },
      { key: 'Bogor Barat', label: 'Bogor Barat' },
      { key: 'Bogor Selatan', label: 'Bogor Selatan' },
      { key: 'Jl. Pajajaran', label: 'Jl. Pajajaran' },
      { key: 'Jalur Tol & Ciawi', label: 'Tol & Ciawi' },
      { key: 'Wilayah Kota Bogor', label: 'Wilayah Lain' },
    ];

    let html = '';
    categories.forEach((item) => {
      const count = catCounts[item.key] || 0;
      if (count === 0 && item.key !== 'ALL') return;
      const isActive = state.activeCategory === item.key ? 'active' : '';
      html += `
        <button class="cat-pill ${isActive}" data-category="${escapeHtml(item.key)}">
          <span>${escapeHtml(item.label)}</span>
          <span class="cat-count">${count}</span>
        </button>
      `;
    });

    el.categoryPills.innerHTML = html;

    el.categoryPills.querySelectorAll('.cat-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        el.categoryPills.querySelectorAll('.cat-pill').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.activeCategory = btn.dataset.category;
        btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        filterAndRender();
      });
    });
  }

  // --- FILTER & SORT LOGIC ---
  function filterAndRender() {
    let list = [...state.allCameras];

    if (state.activeTab === 'favorites') {
      list = list.filter((c) => state.favorites.has(c.id));
    }

    if (state.activeCategory !== 'ALL') {
      list = list.filter((c) => c.category === state.activeCategory);
    }

    if (state.statusFilter === 'online') {
      list = list.filter((c) => c.is_active);
    } else if (state.statusFilter === 'standby') {
      list = list.filter((c) => !c.is_active);
    }

    if (state.searchQuery.trim()) {
      const q = state.searchQuery.toLowerCase().trim();
      const normalizedId = q.replace(/^#/, '');
      list = list.filter((c) => {
        const name = (c.name || '').toLowerCase();
        const fullTitle = (c.full_title || '').toLowerCase();
        const cat = (c.category || '').toLowerCase();
        return (
          name.includes(q) ||
          fullTitle.includes(q) ||
          cat.includes(q) ||
          (normalizedId !== '' && c.id.toString() === normalizedId)
        );
      });
    }

    if (state.sortBy === 'id-asc') {
      list.sort((a, b) => a.id - b.id);
    } else if (state.sortBy === 'id-desc') {
      list.sort((a, b) => b.id - a.id);
    } else if (state.sortBy === 'name-asc') {
      list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    } else if (state.sortBy === 'status-online') {
      list.sort((a, b) => (b.is_active ? 1 : 0) - (a.is_active ? 1 : 0));
    }

    state.filteredCameras = list;

    if (el.resultsCounter) {
      el.resultsCounter.innerHTML = `Menampilkan <strong>${list.length}</strong> dari <strong>${state.allCameras.length}</strong> CCTV`;
    }
    if (el.activeViewCount) {
      el.activeViewCount.textContent = state.allCameras.length;
    }

    renderGrid(list);
  }

  // --- RENDER GRID CARDS ---
  function renderGrid(cameras) {
    if (!el.cctvGrid) return;

    destroyAllCardPlayers();

    if (cameras.length === 0) {
      el.cctvGrid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"/>
          </svg>
          <h3>${state.allCameras.length === 0 ? 'Data CCTV Tidak Tersedia' : 'Tidak Ada CCTV yang Cocok'}</h3>
          <p>${
            state.allCameras.length === 0
              ? 'Pastikan file cctv_bogor.js atau cctv_bogor.json tersedia dan dapat diakses.'
              : 'Coba kata kunci lain atau ubah filter distrik / status di atas.'
          }</p>
        </div>
      `;
      return;
    }

    el.cctvGrid.innerHTML = cameras.map((cam) => createCardHtml(cam)).join('');
  }

  function createCardHtml(cam) {
    const isFav = state.favorites.has(cam.id);
    const statusClass = cam.is_active ? 'live' : 'standby';
    const statusText = cam.is_active ? 'LIVE' : 'STANDBY';
    const playHint = cam.is_active ? 'KLIK UNTUK LIVE PREVIEW' : 'STANDBY • KLIK COBA PUTAR';
    const safeName = escapeHtml(cam.name);
    const safeFullTitle = escapeHtml(cam.full_title || cam.name);
    const safeCategory = escapeHtml(cam.category || 'Wilayah Kota Bogor');
    const safeStreamUrl = escapeHtml(sanitizeUrl(cam.stream_url));
    const camId = Number(cam.id);

    return `
      <div class="cctv-card" id="card-${camId}" data-id="${camId}">
        <div class="card-media" id="media-wrap-${camId}">
          <div class="card-overlay-top">
            <span class="status-badge ${statusClass}">${statusText}</span>
            <span class="card-id-badge">#${camId}</span>
          </div>

          <video id="video-card-${camId}" playsinline muted loop style="display: none;"></video>

          <div class="video-placeholder" id="placeholder-${camId}" role="button" tabindex="0" aria-label="Putar preview ${safeName}" title="Klik untuk memutar live">
            <div class="cam-icon-glow">
              <svg width="24" height="24" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M8 5v14l11-7z"/>
              </svg>
            </div>
            <span class="play-hint">${playHint}</span>
          </div>

          <div class="card-overlay-bottom">
            <button class="media-btn btn-toggle-card-play" data-id="${camId}" aria-label="Putar atau hentikan ${safeName}" title="Putar / Hentikan di Kartu">
              <svg width="15" height="15" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M8 5v14l11-7z"/>
              </svg>
            </button>
            <button class="media-btn btn-open-cinema" data-id="${camId}" aria-label="Buka layar penuh ${safeName}" title="Buka Layar Cinema / Spotlight">
              <svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4"/>
              </svg>
            </button>
          </div>
        </div>

        <div class="cctv-card-body">
          <div class="card-title-row">
            <h4 class="cctv-title" title="${safeFullTitle}">${safeName}</h4>
            <button class="fav-btn ${isFav ? 'favorited' : ''}" data-id="${camId}" aria-label="${isFav ? 'Hapus dari Favorit' : 'Tambah ke Favorit'}" aria-pressed="${isFav}" title="${isFav ? 'Hapus dari Favorit' : 'Tambah ke Favorit'}">
              <svg width="18" height="18" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"/>
              </svg>
            </button>
          </div>

          <div class="cctv-meta-row">
            <span class="location-tag">
              <svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z"/>
                <path stroke-linecap="round" stroke-linejoin="round" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z"/>
              </svg>
              ${safeCategory}
            </span>
            <span class="stream-tech-tag">HLS 720p</span>
          </div>
        </div>

        <div class="cctv-card-footer">
          <div class="action-links">
            <button class="btn btn-sm btn-glass btn-copy-stream" data-stream="${safeStreamUrl}" title="Salin URL Stream .m3u8">
              <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/>
              </svg>
              <span>M3U8</span>
            </button>
            <button class="btn btn-sm btn-glass btn-add-matrix" data-id="${camId}" title="Tambahkan ke Matrix Wall">
              <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4"/>
              </svg>
              <span>Wall</span>
            </button>
          </div>
          <button class="btn btn-sm btn-primary btn-open-cinema" data-id="${camId}">
            <span>Tonton Live</span>
            <svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"/>
            </svg>
          </button>
        </div>
      </div>
    `;
  }

  // --- HLS ATTACHMENT WITH BOUNDED RETRIES ---
  function createBoundedHlsPlayer(video, streamUrl, options = {}) {
    const {
      backBufferLength = 30,
      onReady = null,
      onLevelLoaded = null,
      onFatalGiveUp = null,
    } = options;

    let retryCount = 0;
    let retryTimer = null;
    let destroyed = false;

    if (typeof Hls !== 'undefined' && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: true,
        backBufferLength,
      });

      hls.loadSource(streamUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (e, data) => {
        retryCount = 0;
        if (onReady) onReady(data);
        video.play().catch((err) => console.log('Autoplay blocked:', err));
      });

      if (onLevelLoaded) {
        hls.on(Hls.Events.LEVEL_LOADED, (e, data) => onLevelLoaded(data));
      }

      hls.on(Hls.Events.ERROR, (event, data) => {
        if (destroyed || !data.fatal) return;

        if (
          (data.type === Hls.ErrorTypes.NETWORK_ERROR ||
            data.type === Hls.ErrorTypes.MEDIA_ERROR) &&
          retryCount < MAX_HLS_RETRIES
        ) {
          retryCount += 1;
          const delayMs = 800 * Math.pow(2, retryCount - 1);
          clearTimeout(retryTimer);
          retryTimer = setTimeout(() => {
            if (destroyed) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              hls.startLoad();
            } else {
              hls.recoverMediaError();
            }
          }, delayMs);
          return;
        }

        if (onFatalGiveUp) onFatalGiveUp(data);
      });

      return {
        destroy: () => {
          destroyed = true;
          clearTimeout(retryTimer);
          try {
            hls.destroy();
          } catch {}
          video.pause();
          video.removeAttribute('src');
          video.load();
        },
      };
    }

    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      const onError = () => {
        if (!destroyed && onFatalGiveUp) onFatalGiveUp({ type: 'NATIVE_ERROR' });
      };
      const onLoaded = () => {
        if (onReady) onReady();
      };
      video.addEventListener('error', onError, { once: true });
      video.addEventListener('loadedmetadata', onLoaded, { once: true });
      video.src = streamUrl;
      video.play().catch((err) => console.log('Native autoplay blocked:', err));

      return {
        destroy: () => {
          destroyed = true;
          video.removeEventListener('error', onError);
          video.removeEventListener('loadedmetadata', onLoaded);
          video.pause();
          video.removeAttribute('src');
          video.load();
        },
      };
    }

    if (onFatalGiveUp) onFatalGiveUp({ type: 'UNSUPPORTED' });
    return { destroy: () => {} };
  }

  // --- PLAY IN CARD (HLS.JS) ---
  function toggleCardPlayback(cam) {
    const video = document.getElementById(`video-card-${cam.id}`);
    const placeholder = document.getElementById(`placeholder-${cam.id}`);
    const playBtn = document.querySelector(`#card-${cam.id} .btn-toggle-card-play`);
    if (!video || !placeholder) return;

    if (state.activeHlsPlayers.has(cam.id)) {
      stopCardPlayback(cam.id);
      return;
    }

    const safeStream = sanitizeUrl(cam.stream_url);
    if (!safeStream) {
      showToast('Kamera ini tidak memiliki link streaming aktif.', 'warn');
      return;
    }

    // Enforce concurrent card player limit to protect CPU & bandwidth
    if (state.activeHlsPlayers.size >= MAX_CARD_PLAYERS) {
      const oldestCamId = state.activeHlsPlayers.keys().next().value;
      if (oldestCamId !== undefined) {
        stopCardPlayback(oldestCamId);
        showToast(
          `Preview #${oldestCamId} dihentikan (maksimal ${MAX_CARD_PLAYERS} preview kartu bersamaan).`,
          'info'
        );
      }
    }

    placeholder.style.display = 'none';
    video.style.display = 'block';

    const playerHandle = createBoundedHlsPlayer(video, safeStream, {
      backBufferLength: 30,
      onFatalGiveUp: () => {
        stopCardPlayback(cam.id);
        showToast(`Stream #${cam.id} (${cam.name}) sedang offline / gagal dimuat.`, 'error');
      },
    });

    state.activeHlsPlayers.set(cam.id, playerHandle);

    if (playBtn) {
      playBtn.innerHTML = `
        <svg width="15" height="15" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>
        </svg>
      `;
      playBtn.title = 'Hentikan Preview';
    }
  }

  function stopCardPlayback(camId) {
    const video = document.getElementById(`video-card-${camId}`);
    const placeholder = document.getElementById(`placeholder-${camId}`);
    const playBtn = document.querySelector(`#card-${camId} .btn-toggle-card-play`);

    if (state.activeHlsPlayers.has(camId)) {
      state.activeHlsPlayers.get(camId).destroy();
      state.activeHlsPlayers.delete(camId);
    }

    if (video) {
      video.style.display = 'none';
    }
    if (placeholder) {
      placeholder.style.display = 'flex';
    }
    if (playBtn) {
      playBtn.innerHTML = `
        <svg width="15" height="15" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M8 5v14l11-7z"/>
        </svg>
      `;
      playBtn.title = 'Putar / Hentikan di Kartu';
    }
  }

  function destroyAllCardPlayers() {
    Array.from(state.activeHlsPlayers.keys()).forEach((camId) => {
      stopCardPlayback(camId);
    });
  }

  // --- CINEMA / SPOTLIGHT VIEW ---
  function syncCinemaButtonsState() {
    const v = el.cinemaVideo;
    if (!v) return;
    if (el.cinemaPlayBtn) {
      el.cinemaPlayBtn.innerHTML = v.paused ? getPlayIcon() : getPauseIcon();
    }
    if (el.cinemaMuteBtn) {
      el.cinemaMuteBtn.style.color = v.muted ? 'var(--text-muted)' : 'var(--accent-emerald)';
    }
  }

  function openCinemaView(cam) {
    if (!cam || !el.cinemaModal || !el.cinemaVideo) return;

    // Avoid duplicate background streams when entering spotlight view
    destroyAllCardPlayers();

    if (!state.currentCinemaCam) {
      state.lastFocusedElement = document.activeElement;
    }
    state.currentCinemaCam = cam;

    if (el.cinemaTitle) el.cinemaTitle.textContent = cam.full_title || cam.name;
    if (el.cinemaId) el.cinemaId.textContent = `#${cam.id}`;
    if (el.cinemaCategory) el.cinemaCategory.textContent = cam.category || 'Wilayah Kota Bogor';
    if (el.cinemaResolution) el.cinemaResolution.textContent = 'Memuat...';

    if (el.cinemaBswLink) {
      const safeDetail = sanitizeUrl(cam.detail_url);
      el.cinemaBswLink.href = safeDetail || '#';
      el.cinemaBswLink.style.display = safeDetail ? 'inline-flex' : 'none';
    }

    if (el.cinemaStatusPill) {
      el.cinemaStatusPill.className = `status-badge ${cam.is_active ? 'live' : 'standby'}`;
      el.cinemaStatusPill.textContent = cam.is_active ? 'LIVE ONLINE' : 'STANDBY';
    }

    el.cinemaModal.style.display = 'flex';
    el.cinemaModal.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';

    startCinemaStream(cam.stream_url);
    syncCinemaButtonsState();

    if (el.cinemaCloseBtn) {
      el.cinemaCloseBtn.focus();
    }
  }

  function startCinemaStream(streamUrl) {
    if (state.cinemaHls) {
      state.cinemaHls.destroy();
      state.cinemaHls = null;
    }

    const video = el.cinemaVideo;
    if (!video) return;

    const safeStream = sanitizeUrl(streamUrl);
    if (!safeStream) {
      showToast('Kamera ini tidak memiliki streaming URL aktif.', 'warn');
      return;
    }

    state.cinemaHls = createBoundedHlsPlayer(video, safeStream, {
      backBufferLength: 45,
      onReady: () => {
        syncCinemaButtonsState();
      },
      onLevelLoaded: () => {
        if (!el.cinemaResolution) return;
        if (video.videoWidth && video.videoHeight) {
          el.cinemaResolution.textContent = `${video.videoWidth}x${video.videoHeight}`;
        } else {
          el.cinemaResolution.textContent = '1280x720 HLS';
        }
      },
      onFatalGiveUp: () => {
        if (el.cinemaResolution) el.cinemaResolution.textContent = 'Offline / Timeout';
        showToast('Gagal memuat feed video HLS setelah beberapa percobaan.', 'error');
      },
    });
  }

  function closeCinemaView() {
    if (state.cinemaHls) {
      state.cinemaHls.destroy();
      state.cinemaHls = null;
    }
    if (el.cinemaModal) {
      el.cinemaModal.style.display = 'none';
      el.cinemaModal.setAttribute('aria-hidden', 'true');
    }
    document.body.style.overflow = '';
    state.currentCinemaCam = null;

    if (state.lastFocusedElement && typeof state.lastFocusedElement.focus === 'function') {
      state.lastFocusedElement.focus();
      state.lastFocusedElement = null;
    }
  }

  function navigateCinema(direction) {
    if (!state.currentCinemaCam) return;
    const list = state.filteredCameras.length > 0 ? state.filteredCameras : state.allCameras;
    if (list.length === 0) return;

    const currentIndex = list.findIndex((c) => c.id === state.currentCinemaCam.id);
    if (currentIndex === -1) return;

    let nextIndex = currentIndex + direction;
    if (nextIndex < 0) nextIndex = list.length - 1;
    if (nextIndex >= list.length) nextIndex = 0;

    openCinemaView(list[nextIndex]);
  }

  // --- SNAPSHOT CAPTURE (SAVE PNG) ---
  function captureSnapshot() {
    const video = el.cinemaVideo;
    if (!video || video.readyState < 2) {
      showToast('Video belum siap diambil gambarnya!', 'warn');
      return;
    }

    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth || 1280;
      canvas.height = video.videoHeight || 720;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      const camName = state.currentCinemaCam ? state.currentCinemaCam.name : 'CCTV';
      const titleLine = 'BSW KOTA BOGOR LIVE CCTV';
      const subLine = `${camName} • ${new Date().toLocaleString('id-ID')}`;

      ctx.font = 'bold 15px sans-serif';
      const titleW = ctx.measureText(titleLine).width;
      ctx.font = '13px sans-serif';
      const subW = ctx.measureText(subLine).width;

      const boxWidth = Math.min(canvas.width - 32, Math.max(240, Math.ceil(Math.max(titleW, subW)) + 24));
      const boxY = Math.max(8, canvas.height - 58);

      ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
      ctx.fillRect(16, boxY, boxWidth, 44);
      ctx.fillStyle = '#10b981';
      ctx.font = 'bold 15px sans-serif';
      ctx.fillText(titleLine, 26, boxY + 19, boxWidth - 20);
      ctx.fillStyle = '#ffffff';
      ctx.font = '13px sans-serif';
      ctx.fillText(subLine, 26, boxY + 37, boxWidth - 20);

      canvas.toBlob((blob) => {
        if (!blob) {
          showToast('Gagal membuat gambar PNG dari frame video.', 'error');
          return;
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const filename = `CCTV_Bogor_${state.currentCinemaCam ? state.currentCinemaCam.id : 'snap'}_${Date.now()}.png`;
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast(`Tangkapan layar tersimpan: ${filename}`, 'success');
      }, 'image/png');
    } catch (err) {
      console.error('Snapshot capture error:', err);
      showToast('Gagal mengambil screenshot (pembatasan CORS pada stream video).', 'error');
    }
  }

  // --- SURVEILLANCE MATRIX WALL ---
  function renderMatrixWall() {
    if (!el.matrixGrid) return;

    destroyAllMatrixPlayers();

    if (state.allCameras.length === 0) {
      el.matrixGrid.className = 'matrix-grid';
      el.matrixGrid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <h3>Data Kamera Tidak Tersedia</h3>
          <p>Muat ulang halaman setelah data katalog tersedia.</p>
        </div>
      `;
      return;
    }

    el.matrixGrid.className = `matrix-grid layout-${state.matrixSize === 4 ? '2x2' : '3x3'}`;

    const slots = [];
    for (let i = 0; i < state.matrixSize; i++) {
      const camId = state.matrixCamIds[i];
      const cam =
        state.allCameras.find((c) => c.id === camId) ||
        state.allCameras[i % state.allCameras.length];
      state.matrixCamIds[i] = cam.id;
      slots.push({ slotIndex: i, cam });
    }
    saveJsonStorage('bogor_cctv_matrix_ids', state.matrixCamIds);

    el.matrixGrid.innerHTML = slots
      .map(
        (s) => `
      <div class="matrix-tile" id="matrix-tile-${s.slotIndex}">
        <div class="matrix-tile-header">
          <select class="matrix-cam-select" data-slot="${s.slotIndex}" aria-label="Pilih kamera slot ${s.slotIndex + 1}">
            ${state.allCameras
              .map(
                (c) => `
              <option value="${Number(c.id)}" ${c.id === s.cam.id ? 'selected' : ''}>
                #${Number(c.id)} ${escapeHtml(c.name)}
              </option>
            `
              )
              .join('')}
          </select>
          <button class="media-btn btn-sm btn-matrix-mute" data-slot="${s.slotIndex}" aria-label="Mute atau Unmute slot ${s.slotIndex + 1}" title="Mute/Unmute">
            <svg width="13" height="13" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>
            </svg>
          </button>
        </div>
        <video id="video-matrix-${s.slotIndex}" playsinline muted loop autoplay></video>
        <div class="matrix-tile-status" id="matrix-status-${s.slotIndex}" style="display: none;">Stream Offline / Timeout</div>
      </div>
    `
      )
      .join('');

    slots.forEach((s) => {
      initMatrixSlotStream(s.slotIndex, s.cam.stream_url);

      const select = document.querySelector(`.matrix-cam-select[data-slot="${s.slotIndex}"]`);
      if (select) {
        select.addEventListener('change', (e) => {
          const newCamId = parseInt(e.target.value, 10);
          const newCam = state.allCameras.find((c) => c.id === newCamId);
          if (newCam) {
            state.matrixCamIds[s.slotIndex] = newCamId;
            saveJsonStorage('bogor_cctv_matrix_ids', state.matrixCamIds);
            initMatrixSlotStream(s.slotIndex, newCam.stream_url);
          }
        });
      }

      const muteBtn = document.querySelector(`.btn-matrix-mute[data-slot="${s.slotIndex}"]`);
      if (muteBtn) {
        muteBtn.addEventListener('click', () => {
          const v = document.getElementById(`video-matrix-${s.slotIndex}`);
          if (v) {
            v.muted = !v.muted;
            muteBtn.style.color = v.muted ? '#fff' : '#10b981';
          }
        });
      }
    });
  }

  function initMatrixSlotStream(slotIndex, streamUrl) {
    const video = document.getElementById(`video-matrix-${slotIndex}`);
    const statusBanner = document.getElementById(`matrix-status-${slotIndex}`);
    if (!video) return;

    if (state.matrixHlsPlayers.has(slotIndex)) {
      state.matrixHlsPlayers.get(slotIndex).destroy();
      state.matrixHlsPlayers.delete(slotIndex);
    }

    if (statusBanner) statusBanner.style.display = 'none';

    const safeStream = sanitizeUrl(streamUrl);
    if (!safeStream) {
      if (statusBanner) statusBanner.style.display = 'flex';
      return;
    }

    const playerHandle = createBoundedHlsPlayer(video, safeStream, {
      backBufferLength: 20,
      onReady: () => {
        if (statusBanner) statusBanner.style.display = 'none';
      },
      onFatalGiveUp: () => {
        if (statusBanner) statusBanner.style.display = 'flex';
      },
    });

    state.matrixHlsPlayers.set(slotIndex, playerHandle);
  }

  function destroyAllMatrixPlayers() {
    state.matrixHlsPlayers.forEach((player) => {
      try {
        player.destroy();
      } catch {}
    });
    state.matrixHlsPlayers.clear();
  }

  function addCamToMatrix(camId) {
    if (!state.matrixCamIds.includes(camId)) {
      state.matrixCamIds.unshift(camId);
      if (state.matrixCamIds.length > 9) state.matrixCamIds.pop();
      saveJsonStorage('bogor_cctv_matrix_ids', state.matrixCamIds);
    }
    showToast(`CCTV #${camId} ditambahkan ke Matrix Surveillance Wall!`, 'success');
  }

  function applyMatrixPreset(preset) {
    const presets = {
      pusat_kota: [79, 76, 75, 122, 130, 133, 134, 111, 204],
      jalan_baru: [170, 169, 171, 163, 172, 176, 175, 177, 161],
      taman_kota: [122, 130, 128, 129, 124, 126, 127, 210, 211],
      tol_ciawi: [175, 177, 215, 108, 173, 174, 181, 182, 79],
    };

    if (presets[preset]) {
      state.matrixCamIds = [...presets[preset]];
      saveJsonStorage('bogor_cctv_matrix_ids', state.matrixCamIds);
      renderMatrixWall();
      showToast(`Preset "${preset.replace('_', ' ').toUpperCase()}" diterapkan!`, 'success');
    }
  }

  // --- FAVORITES TOGGLE ---
  function toggleFavorite(camId, btn) {
    if (state.favorites.has(camId)) {
      state.favorites.delete(camId);
      if (btn) {
        btn.classList.remove('favorited');
        btn.setAttribute('aria-pressed', 'false');
        btn.setAttribute('aria-label', 'Tambah ke Favorit');
        btn.title = 'Tambah ke Favorit';
        const svg = btn.querySelector('svg');
        if (svg) svg.setAttribute('fill', 'none');
      }
      showToast(`CCTV #${camId} dihapus dari Favorit`, 'info');
    } else {
      state.favorites.add(camId);
      if (btn) {
        btn.classList.add('favorited');
        btn.setAttribute('aria-pressed', 'true');
        btn.setAttribute('aria-label', 'Hapus dari Favorit');
        btn.title = 'Hapus dari Favorit';
        const svg = btn.querySelector('svg');
        if (svg) svg.setAttribute('fill', 'currentColor');
      }
      showToast(`CCTV #${camId} disimpan ke Favorit`, 'success');
    }

    saveJsonStorage('bogor_cctv_favs', [...state.favorites]);
    updateHeaderStats();

    if (state.activeTab === 'favorites') {
      filterAndRender();
    }
  }

  // --- CLIPBOARD & TOAST ---
  function copyToClipboard(text, successMsg) {
    if (!text) {
      showToast('Link streaming tidak tersedia', 'warn');
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => showToast(successMsg, 'success'))
        .catch(() => fallbackCopy(text, successMsg));
    } else {
      fallbackCopy(text, successMsg);
    }
  }

  function fallbackCopy(text, successMsg) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    showToast(successMsg, 'success');
  }

  function showToast(message, type = 'info') {
    if (!el.toastContainer) return;
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.setAttribute('role', 'status');

    let iconSvg = '';
    if (type === 'success') {
      iconSvg = `<svg width="18" height="18" fill="none" stroke="#10b981" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>`;
    } else if (type === 'error') {
      iconSvg = `<svg width="18" height="18" fill="none" stroke="#ef4444" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>`;
    } else {
      iconSvg = `<svg width="18" height="18" fill="none" stroke="#06b6d4" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`;
    }

    toast.innerHTML = iconSvg;
    const msgSpan = document.createElement('span');
    msgSpan.textContent = String(message ?? '');
    toast.appendChild(msgSpan);
    el.toastContainer.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      toast.style.transition = 'all 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 3200);
  }

  // --- DOWNLOAD HELPERS ---
  function triggerDownload(content, filename, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast(`File ${filename} berhasil diunduh!`, 'success');
  }

  function downloadM3u() {
    let m3u = '#EXTM3U name="BSW Kota Bogor Live CCTV"\n\n';
    state.allCameras.forEach((cam) => {
      const safeStream = sanitizeUrl(cam.stream_url);
      if (safeStream) {
        m3u += `#EXTINF:-1 tvg-id="${sanitizeM3uAttr(cam.id)}" tvg-name="${sanitizeM3uAttr(cam.name)}" group-title="${sanitizeM3uAttr(cam.category)}",${sanitizeM3uAttr(cam.full_title || cam.name)}\n`;
        m3u += `${safeStream}\n\n`;
      }
    });
    triggerDownload(m3u, 'bogor_cctv.m3u', 'application/x-mpegurl');
  }

  function downloadJson() {
    const out = {
      source: state.metadata.source || 'BSW Kota Bogor (Bogor Single Window)',
      source_url: state.metadata.source_url || 'https://bsw.kotabogor.go.id/cctv',
      scraped_at: state.metadata.scraped_at || null,
      downloaded_at: new Date().toISOString(),
      total: state.allCameras.length,
      online_count: state.allCameras.filter((c) => c.is_active).length,
      cameras: state.allCameras,
    };
    triggerDownload(JSON.stringify(out, null, 2), 'cctv_bogor.json', 'application/json');
  }

  function downloadCsv() {
    let csv = 'ID,Name,Full Title,Category,Status,Is Active,Stream URL (m3u8),Detail URL\n';
    state.allCameras.forEach((c) => {
      csv += [
        escapeCsvCell(c.id),
        escapeCsvCell(c.name),
        escapeCsvCell(c.full_title || c.name),
        escapeCsvCell(c.category),
        escapeCsvCell(c.status),
        escapeCsvCell(Boolean(c.is_active)),
        escapeCsvCell(c.stream_url || ''),
        escapeCsvCell(c.detail_url || ''),
      ].join(',') + '\n';
    });
    triggerDownload(csv, 'cctv_bogor.csv', 'text/csv;charset=utf-8');
  }

  // --- EVENT LISTENERS ---
  function setupEventListeners() {
    // Event delegation on CCTV Grid
    if (el.cctvGrid) {
      el.cctvGrid.addEventListener('click', (e) => {
        const placeholder = e.target.closest('.video-placeholder');
        if (placeholder) {
          const card = placeholder.closest('.cctv-card');
          const camId = Number(card?.dataset.id);
          const cam = state.allCameras.find((c) => c.id === camId);
          if (cam) toggleCardPlayback(cam);
          return;
        }

        const playBtn = e.target.closest('.btn-toggle-card-play');
        if (playBtn) {
          e.stopPropagation();
          const cam = state.allCameras.find((c) => c.id === Number(playBtn.dataset.id));
          if (cam) toggleCardPlayback(cam);
          return;
        }

        const cinemaBtn = e.target.closest('.btn-open-cinema');
        if (cinemaBtn) {
          e.stopPropagation();
          const cam = state.allCameras.find((c) => c.id === Number(cinemaBtn.dataset.id));
          if (cam) openCinemaView(cam);
          return;
        }

        const favBtn = e.target.closest('.fav-btn');
        if (favBtn) {
          e.stopPropagation();
          toggleFavorite(Number(favBtn.dataset.id), favBtn);
          return;
        }

        const copyBtn = e.target.closest('.btn-copy-stream');
        if (copyBtn) {
          e.stopPropagation();
          copyToClipboard(copyBtn.dataset.stream, 'Link HLS m3u8 berhasil disalin!');
          return;
        }

        const addWallBtn = e.target.closest('.btn-add-matrix');
        if (addWallBtn) {
          e.stopPropagation();
          addCamToMatrix(Number(addWallBtn.dataset.id));
        }
      });

      el.cctvGrid.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          const placeholder = e.target.closest('.video-placeholder');
          if (placeholder) {
            e.preventDefault();
            const card = placeholder.closest('.cctv-card');
            const cam = state.allCameras.find((c) => c.id === Number(card?.dataset.id));
            if (cam) toggleCardPlayback(cam);
          }
        }
      });
    }

    // Search input with debounce
    if (el.searchInput) {
      el.searchInput.addEventListener('input', (e) => {
        state.searchQuery = e.target.value;
        if (el.searchClearBtn) {
          el.searchClearBtn.style.display = state.searchQuery ? 'block' : 'none';
        }
        clearTimeout(state.searchDebounceTimer);
        state.searchDebounceTimer = setTimeout(() => {
          filterAndRender();
        }, SEARCH_DEBOUNCE_MS);
      });
    }

    if (el.searchClearBtn) {
      el.searchClearBtn.addEventListener('click', () => {
        clearTimeout(state.searchDebounceTimer);
        if (el.searchInput) el.searchInput.value = '';
        state.searchQuery = '';
        el.searchClearBtn.style.display = 'none';
        filterAndRender();
      });
    }

    if (el.statusSelect) {
      el.statusSelect.addEventListener('change', (e) => {
        state.statusFilter = e.target.value;
        filterAndRender();
      });
    }

    if (el.sortSelect) {
      el.sortSelect.addEventListener('change', (e) => {
        state.sortBy = e.target.value;
        filterAndRender();
      });
    }

    el.tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        el.tabBtns.forEach((b) => {
          b.classList.remove('active');
          b.setAttribute('aria-selected', 'false');
        });
        btn.classList.add('active');
        btn.setAttribute('aria-selected', 'true');
        btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        const tab = btn.dataset.tab;
        state.activeTab = tab;
        switchTab(tab);
      });
    });

    el.densityBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        applyGridDensity(btn.dataset.density);
      });
    });

    if (el.btnBackToTop) {
      el.btnBackToTop.addEventListener('click', () => {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });

      window.addEventListener(
        'scroll',
        () => {
          if (window.scrollY > 300) {
            el.btnBackToTop.classList.add('visible');
          } else {
            el.btnBackToTop.classList.remove('visible');
          }
        },
        { passive: true }
      );
    }

    if (el.matrixLayoutSelect) {
      el.matrixLayoutSelect.addEventListener('change', (e) => {
        state.matrixSize = parseInt(e.target.value, 10) === 9 ? 9 : 4;
        saveJsonStorage('bogor_cctv_matrix_size', state.matrixSize);
        renderMatrixWall();
      });
    }

    if (el.matrixPresetSelect) {
      el.matrixPresetSelect.addEventListener('change', (e) => {
        if (e.target.value) {
          applyMatrixPreset(e.target.value);
          e.target.value = '';
        }
      });
    }

    if (el.btnRefreshMatrix) {
      el.btnRefreshMatrix.addEventListener('click', () => {
        renderMatrixWall();
        showToast('Memuat ulang seluruh stream Matrix Wall...', 'info');
      });
    }

    // Modal Cinema controls
    if (el.cinemaCloseBtn) el.cinemaCloseBtn.addEventListener('click', closeCinemaView);
    if (el.cinemaModal) {
      el.cinemaModal.addEventListener('click', (e) => {
        if (e.target === el.cinemaModal) closeCinemaView();
      });

      const playerWrap = el.cinemaModal.querySelector('.modal-player-wrap');
      let hideControlsTimer = null;
      if (playerWrap) {
        const toggleControlsOnTouch = () => {
          playerWrap.classList.add('show-controls');
          clearTimeout(hideControlsTimer);
          hideControlsTimer = setTimeout(() => {
            playerWrap.classList.remove('show-controls');
          }, 4000);
        };
        playerWrap.addEventListener('touchstart', toggleControlsOnTouch, { passive: true });
        playerWrap.addEventListener('click', toggleControlsOnTouch);
      }
    }

    if (el.cinemaVideo) {
      el.cinemaVideo.addEventListener('play', syncCinemaButtonsState);
      el.cinemaVideo.addEventListener('pause', syncCinemaButtonsState);
      el.cinemaVideo.addEventListener('volumechange', syncCinemaButtonsState);
    }

    if (el.cinemaPlayBtn) {
      el.cinemaPlayBtn.addEventListener('click', () => {
        const v = el.cinemaVideo;
        if (!v) return;
        if (v.paused) {
          v.play().catch((err) => console.log('Cinema play failed:', err));
        } else {
          v.pause();
        }
      });
    }

    if (el.cinemaMuteBtn) {
      el.cinemaMuteBtn.addEventListener('click', () => {
        const v = el.cinemaVideo;
        if (!v) return;
        v.muted = !v.muted;
      });
    }

    if (el.cinemaPipBtn) {
      el.cinemaPipBtn.addEventListener('click', () => {
        if (document.pictureInPictureElement) {
          document.exitPictureInPicture().catch(() => {});
        } else if (el.cinemaVideo && el.cinemaVideo.requestPictureInPicture) {
          el.cinemaVideo.requestPictureInPicture().catch(() => {
            showToast('Picture-in-Picture tidak didukung pada browser/video ini.', 'warn');
          });
        }
      });
    }

    if (el.cinemaFullscreenBtn) {
      el.cinemaFullscreenBtn.addEventListener('click', () => {
        const wrap = el.cinemaModal?.querySelector('.modal-player-wrap');
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        } else if (wrap && wrap.requestFullscreen) {
          wrap.requestFullscreen().catch(() => {});
        }
      });
    }

    if (el.cinemaSnapshotBtn) el.cinemaSnapshotBtn.addEventListener('click', captureSnapshot);
    if (el.cinemaPrevBtn) el.cinemaPrevBtn.addEventListener('click', () => navigateCinema(-1));
    if (el.cinemaNextBtn) el.cinemaNextBtn.addEventListener('click', () => navigateCinema(1));

    // Keyboard Shortcuts
    document.addEventListener('keydown', (e) => {
      if (!el.cinemaModal || el.cinemaModal.style.display !== 'flex') return;

      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.key === 'Escape') {
        closeCinemaView();
      } else if (e.key === 'ArrowLeft') {
        navigateCinema(-1);
      } else if (e.key === 'ArrowRight') {
        navigateCinema(1);
      } else if (e.key === 'k' || (e.key === ' ' && tag !== 'BUTTON' && tag !== 'A')) {
        e.preventDefault();
        if (el.cinemaPlayBtn) el.cinemaPlayBtn.click();
      }
    });

    // Downloads
    if (el.btnDownloadM3u) el.btnDownloadM3u.addEventListener('click', downloadM3u);
    const btnDownloadM3u2 = document.getElementById('btnDownloadM3u2');
    if (btnDownloadM3u2) btnDownloadM3u2.addEventListener('click', downloadM3u);
    if (el.btnDownloadJson) el.btnDownloadJson.addEventListener('click', downloadJson);
    if (el.btnDownloadCsv) el.btnDownloadCsv.addEventListener('click', downloadCsv);
  }

  function switchTab(tab) {
    const isGridView = tab === 'grid' || tab === 'favorites';

    if (el.filterSection) {
      el.filterSection.style.display = isGridView ? 'flex' : 'none';
    }
    if (el.densityControls) {
      el.densityControls.style.display = isGridView ? 'flex' : 'none';
    }

    if (tab === 'matrix') {
      destroyAllCardPlayers();
      if (el.gridContainer) el.gridContainer.style.display = 'none';
      if (el.m3uViewContainer) el.m3uViewContainer.style.display = 'none';
      if (el.matrixContainer) {
        el.matrixContainer.style.display = 'flex';
        renderMatrixWall();
      }
    } else if (tab === 'm3u') {
      destroyAllCardPlayers();
      destroyAllMatrixPlayers();
      if (el.gridContainer) el.gridContainer.style.display = 'none';
      if (el.matrixContainer) el.matrixContainer.style.display = 'none';
      if (el.m3uViewContainer) el.m3uViewContainer.style.display = 'block';
    } else {
      destroyAllMatrixPlayers();
      if (el.matrixContainer) el.matrixContainer.style.display = 'none';
      if (el.m3uViewContainer) el.m3uViewContainer.style.display = 'none';
      if (el.gridContainer) el.gridContainer.style.display = 'block';
      filterAndRender();
    }
  }

  function applyGridDensity(density) {
    state.gridDensity = density;
    try {
      localStorage.setItem('bogor_cctv_density', density);
    } catch {}
    if (el.cctvGrid) {
      el.cctvGrid.className = `cctv-grid ${density}`;
    }
    el.densityBtns.forEach((b) => {
      b.classList.toggle('active', b.dataset.density === density);
    });
  }

  function getPlayIcon() {
    return `<svg width="18" height="18" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>`;
  }

  function getPauseIcon() {
    return `<svg width="18" height="18" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>`;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
  } else {
    initApp();
  }
})();

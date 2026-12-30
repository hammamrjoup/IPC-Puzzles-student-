/**
 * IPC Training Puzzles - Unified Play Mode (Individual / Groups),
 * Participant Registration, Cross-Game Scoring (All 5 Modules),
 * and Live Supervisor Results Board with Student Sharing.
 */
(function () {
  'use strict';

  const GAMES_META = {
    'puzzle':           { id: 'puzzle',           num: 1, icon: '🧩', shortAr: 'السلسلة',      titleAr: 'كسر سلسلة انتقال العدوى',       titleEn: 'Chain of Infection',      maxScore: 900 },
    'icebreaker':       { id: 'icebreaker',       num: 2, icon: '🧊', shortAr: 'المفاهيم',     titleAr: 'كسر الجليد ومطابقة المفاهيم',   titleEn: 'Match Definitions',       maxScore: 350 },
    'guardians':        { id: 'guardians',        num: 3, icon: '🛡️', shortAr: 'درع الوقاية',  titleAr: 'درع الوقاية (PPE Challenge)',   titleEn: 'PPE Challenge',           maxScore: 100 },
    'safe-injection':   { id: 'safe-injection',   num: 4, icon: '💉', shortAr: 'الحقن الآمن',  titleAr: 'تحدّي الحقن الآمن',             titleEn: 'Safe Injection',          maxScore: 100 },
    'bundle-challenge': { id: 'bundle-challenge', num: 5, icon: '📦', shortAr: 'أكمل الحزمة',  titleAr: 'أكمل الحزمة (HAI Bundle)',      titleEn: 'HAI Bundle Challenge',    maxScore: 100 }
  };
  const GAME_ORDER = ['puzzle', 'icebreaker', 'guardians', 'safe-injection', 'bundle-challenge'];

  const STORAGE_KEYS = {
    ACTIVE_PARTICIPANT: 'ipc_unified_active_participant_v2',
    LOCAL_DB: 'ipc_unified_results_db_v2'
  };

  let state = {
    participant: null,          // { id, mode: 'individual'|'group', name, department, members: [], registeredAt }
    db: { resultsShared: false, updatedAt: null, participants: [] },
    serverOnline: false,
    serverChecked: false,
    serverLanOrigin: '',
    filterMode: 'all',          // 'all' | 'individual' | 'group'
    filterGame: 'all',          // 'all' | gameId
    entryStep: 1,               // 1 = choose mode, 2 = enter names
    selectedMode: 'individual',
    snapshotMode: false,        // true when opened via ?resultsSnapshot=...
    pollTimer: null
  };

  // =========================================================================
  // HELPERS
  // =========================================================================
  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function genId(prefix) {
    let rand = '';
    if (window.crypto && window.crypto.getRandomValues) {
      const arr = new Uint8Array(6);
      window.crypto.getRandomValues(arr);
      rand = Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
    } else {
      rand = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }
    return (prefix || 'p') + '_' + rand;
  }

  function isSupervisorAuthed() {
    return sessionStorage.getItem('ipc_trainer_authed') === 'true';
  }

  function formatDuration(secs) {
    const s = Math.max(0, Math.round(Number(secs) || 0));
    if (!s) return '—';
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? '0' : ''}${r}`;
  }

  function notifyToast(title, msg, tone) {
    if (typeof window.showToast === 'function') {
      window.showToast(title, msg, tone || 'cyan');
    }
  }

  function copyStr(text) {
    if (typeof window.copyTextToClipboard === 'function') {
      window.copyTextToClipboard(text);
      return;
    }
    try {
      navigator.clipboard.writeText(text);
      notifyToast('📋 تم النسخ', 'تم نسخ النص إلى الحافظة بنجاح.', 'emerald');
    } catch (e) {
      window.prompt('انسخ النص التالي:', text);
    }
  }

  // --- UTF-8 Base64url + Checksum for Portable Result Codes & Snapshots ---
  function fnvChecksum(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36).toUpperCase().padStart(6, '0').slice(-6);
  }

  function encodeB64Json(obj) {
    const json = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    bytes.forEach(b => { bin += String.fromCharCode(b); });
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function decodeB64Json(b64url) {
    let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function encodeResultCode(participant, gameEntry) {
    try {
      const payload = {
        id: participant.id,
        m: participant.mode === 'group' ? 'g' : 'i',
        n: participant.name,
        d: participant.department || '',
        mb: Array.isArray(participant.members) ? participant.members : [],
        g: gameEntry.gameId,
        sc: Math.round(Number(gameEntry.score) || 0),
        ms: Math.round(Number(gameEntry.maxScore) || 100),
        pc: Math.round(Number(gameEntry.percentage) || 0),
        du: Math.round(Number(gameEntry.durationSeconds) || 0),
        pt: gameEntry.progressText || '',
        ts: gameEntry.completedAt || new Date().toISOString()
      };
      const b64 = encodeB64Json(payload);
      const chk = fnvChecksum(b64 + '|IPCR2');
      return `IPCR-${b64}-${chk}`;
    } catch (e) {
      return '';
    }
  }

  function decodeResultCode(rawCode) {
    const clean = String(rawCode || '').trim().replace(/\s+/g, '');
    const m = clean.match(/^IPCR-([A-Za-z0-9\-_]+)-([A-Z0-9]+)$/i);
    if (!m) {
      // Also accept legacy IPC1-... solo codes
      if (typeof window.decodeSoloResultCode === 'function' && /^IPC1-/i.test(clean)) {
        const leg = window.decodeSoloResultCode(clean);
        if (leg && leg.ok && leg.data) {
          return {
            ok: true,
            data: {
              id: leg.data.t || genId('imp'),
              m: 'i',
              n: leg.data.n,
              d: '',
              mb: [],
              g: leg.data.g,
              sc: leg.data.sc || 0,
              ms: leg.data.ms || 100,
              pc: leg.data.pc || 0,
              du: leg.data.du || 0,
              pt: leg.data.pt || '',
              ts: leg.data.ts || new Date().toISOString()
            }
          };
        }
      }
      return { ok: false, error: 'صيغة رمز النتيجة غير صحيحة (يجب أن يبدأ بـ IPCR- أو IPC1-).' };
    }
    const b64 = m[1];
    const chk = m[2].toUpperCase();
    if (fnvChecksum(b64 + '|IPCR2') !== chk) {
      return { ok: false, error: 'الرمز غير مكتمل أو تالف — يرجى نسخه بالكامل.' };
    }
    try {
      const data = decodeB64Json(b64);
      if (!data || !data.n || !data.g) return { ok: false, error: 'بيانات النتيجة غير مكتملة.' };
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: 'تعذر فك تشفير رمز النتيجة.' };
    }
  }

  // =========================================================================
  // LOCAL STORAGE & SERVER SYNC
  // =========================================================================
  function loadLocalDb() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.LOCAL_DB);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            resultsShared: !!parsed.resultsShared,
            updatedAt: parsed.updatedAt || null,
            participants: Array.isArray(parsed.participants) ? parsed.participants : []
          };
        }
      }
    } catch (e) {}
    return { resultsShared: false, updatedAt: null, participants: [] };
  }

  function saveLocalDb(db) {
    try {
      db.updatedAt = new Date().toISOString();
      localStorage.setItem(STORAGE_KEYS.LOCAL_DB, JSON.stringify(db));
    } catch (e) {}
  }

  function loadActiveParticipant() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEYS.ACTIVE_PARTICIPANT);
      if (raw) {
        const p = JSON.parse(raw);
        if (p && p.id && p.name) return p;
      }
    } catch (e) {}
    return null;
  }

  function saveActiveParticipant(p) {
    state.participant = p;
    try {
      if (p) sessionStorage.setItem(STORAGE_KEYS.ACTIVE_PARTICIPANT, JSON.stringify(p));
      else sessionStorage.removeItem(STORAGE_KEYS.ACTIVE_PARTICIPANT);
    } catch (e) {}
    syncParticipantIntoExistingGameVars(p);
  }

  function syncParticipantIntoExistingGameVars(p) {
    if (!p) return;
    try {
      if (typeof window.teams !== 'undefined' && Array.isArray(window.teams) && window.teams[0]) {
        window.teams[0].name = p.mode === 'group' ? p.name : p.name;
        if (typeof window.renderTeamTabs === 'function') window.renderTeamTabs();
      }
    } catch (e) {}
  }

  function upsertLocalParticipant(p) {
    const db = loadLocalDb();
    let existing = db.participants.find(x => x.id === p.id);
    const now = new Date().toISOString();
    if (!existing) {
      existing = {
        id: p.id,
        mode: p.mode === 'group' ? 'group' : 'individual',
        name: p.name,
        department: p.department || '',
        members: Array.isArray(p.members) ? p.members : [],
        registeredAt: p.registeredAt || now,
        updatedAt: now,
        games: {}
      };
      db.participants.push(existing);
    } else {
      existing.mode = p.mode === 'group' ? 'group' : 'individual';
      existing.name = p.name;
      existing.department = p.department || '';
      existing.members = Array.isArray(p.members) ? p.members : [];
      existing.updatedAt = now;
      if (!existing.games) existing.games = {};
    }
    saveLocalDb(db);
    if (!state.serverOnline) state.db = db;
    return existing;
  }

  function upsertLocalGameRecord(participant, gameId, payload, status) {
    const db = loadLocalDb();
    let existing = db.participants.find(x => x.id === participant.id);
    const now = new Date().toISOString();
    if (!existing) {
      existing = {
        id: participant.id,
        mode: participant.mode === 'group' ? 'group' : 'individual',
        name: participant.name,
        department: participant.department || '',
        members: Array.isArray(participant.members) ? participant.members : [],
        registeredAt: participant.registeredAt || now,
        updatedAt: now,
        games: {}
      };
      db.participants.push(existing);
    }
    if (!existing.games) existing.games = {};
    const prev = existing.games[gameId];
    if (prev && prev.status === 'completed' && status === 'in_progress') {
      return prev;
    }
    const gMeta = GAMES_META[gameId] || { maxScore: 100 };
    const entry = {
      gameId,
      status: status || 'completed',
      score: Math.round(Number(payload.score) || 0),
      maxScore: Math.round(Number(payload.maxScore || gMeta.maxScore) || 100),
      percentage: Math.max(0, Math.min(100, Math.round(Number(payload.percentage) || 0))),
      durationSeconds: Math.max(0, Math.round(Number(payload.durationSeconds) || 0)),
      progressText: payload.progressText || '',
      updatedAt: now,
      completedAt: status === 'completed' ? now : (prev ? prev.completedAt : null)
    };
    existing.games[gameId] = entry;
    existing.updatedAt = now;
    saveLocalDb(db);
    if (!state.serverOnline) state.db = db;
    return entry;
  }

  async function checkServerAvailability() {
    if (!window.location.protocol.startsWith('http')) {
      state.serverOnline = false;
      state.serverChecked = true;
      return false;
    }
    try {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const tmr = ctrl ? setTimeout(() => ctrl.abort(), 1800) : null;
      const res = await fetch('/api/server-info', { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
      if (tmr) clearTimeout(tmr);
      if (!res.ok) throw new Error('no_server');
      const data = await res.json();
      if (data && data.ok) {
        state.serverOnline = true;
        state.serverChecked = true;
        state.serverLanOrigin = data.lanOrigin || window.location.origin;
        return true;
      }
    } catch (e) {}
    state.serverOnline = false;
    state.serverChecked = true;
    return false;
  }

  async function fetchStateFromServer() {
    if (state.snapshotMode) return;
    if (!state.serverChecked) await checkServerAvailability();
    if (!state.serverOnline) {
      state.db = loadLocalDb();
      refreshAllUI();
      return;
    }
    try {
      const res = await fetch('/api/results/state', { cache: 'no-store' });
      if (!res.ok) throw new Error('err');
      const data = await res.json();
      if (data && data.ok) {
        const wasShared = state.db.resultsShared;
        state.db = {
          resultsShared: !!data.resultsShared,
          updatedAt: data.updatedAt || null,
          participants: Array.isArray(data.participants) ? data.participants : []
        };
        if (!wasShared && state.db.resultsShared && !isSupervisorAuthed()) {
          notifyToast('🏆 المشرف شارك لوحة النتائج!', 'يمكنك الآن عرض ترتيب المشاركين والنتائج المباشرة.', 'emerald');
        }
        refreshAllUI();
      }
    } catch (e) {
      state.db = loadLocalDb();
      refreshAllUI();
    }
  }

  async function pushRegisterToServer(p) {
    if (!state.serverChecked) await checkServerAvailability();
    if (!state.serverOnline) return;
    try {
      await fetch('/api/results/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(p)
      });
      await fetchStateFromServer();
    } catch (e) {}
  }

  async function pushGameToServer(participant, entry) {
    if (!state.serverChecked) await checkServerAvailability();
    if (!state.serverOnline) return;
    try {
      await fetch('/api/results/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          participantId: participant.id,
          mode: participant.mode,
          name: participant.name,
          department: participant.department || '',
          members: participant.members || [],
          gameId: entry.gameId,
          status: entry.status,
          score: entry.score,
          maxScore: entry.maxScore,
          percentage: entry.percentage,
          durationSeconds: entry.durationSeconds,
          progressText: entry.progressText
        })
      });
      await fetchStateFromServer();
    } catch (e) {}
  }

  // =========================================================================
  // RANKING & STATS ENGINE
  // =========================================================================
  function computeParticipantStats(p, gameFilter) {
    const games = p.games || {};
    if (gameFilter && gameFilter !== 'all') {
      const g = games[gameFilter];
      return {
        completedCount: g && g.status === 'completed' ? 1 : 0,
        inProgressCount: g && g.status === 'in_progress' ? 1 : 0,
        totalScore: g ? (Number(g.score) || 0) : 0,
        totalMax: g ? (Number(g.maxScore) || (GAMES_META[gameFilter] ? GAMES_META[gameFilter].maxScore : 100)) : (GAMES_META[gameFilter] ? GAMES_META[gameFilter].maxScore : 100),
        avgPct: g ? (Number(g.percentage) || 0) : 0,
        totalDuration: g ? (Number(g.durationSeconds) || 0) : 0,
        status: g ? g.status : 'not_started',
        progressText: g ? (g.progressText || '') : ''
      };
    }

    let completedCount = 0;
    let inProgressCount = 0;
    let totalScore = 0;
    let pctSum = 0;
    let pctCount = 0;
    let totalDuration = 0;

    GAME_ORDER.forEach(gid => {
      const g = games[gid];
      if (!g) return;
      if (g.status === 'completed') {
        completedCount++;
        totalScore += Number(g.score) || 0;
        pctSum += Number(g.percentage) || 0;
        pctCount++;
        totalDuration += Number(g.durationSeconds) || 0;
      } else if (g.status === 'in_progress') {
        inProgressCount++;
        totalScore += Number(g.score) || 0;
      }
    });

    const avgPct = pctCount > 0 ? Math.round(pctSum / pctCount) : 0;
    const status = completedCount >= 5 ? 'completed_all' : (completedCount > 0 ? 'completed' : (inProgressCount > 0 ? 'in_progress' : 'registered'));
    return { completedCount, inProgressCount, totalScore, totalMax: 1550, avgPct, totalDuration, status, progressText: `${completedCount} / 5 ألعاب` };
  }

  function getFilteredRankedParticipants(modeFilter, gameFilter) {
    const list = Array.isArray(state.db.participants) ? state.db.participants : [];
    const filtered = list.filter(p => {
      if (modeFilter === 'individual' && p.mode !== 'individual') return false;
      if (modeFilter === 'group' && p.mode !== 'group') return false;
      if (gameFilter && gameFilter !== 'all') {
        // Keep participants who have started or completed this game, or show all if none started
        return !!(p.games && p.games[gameFilter]);
      }
      return true;
    });

    const enriched = filtered.map(p => ({
      participant: p,
      stats: computeParticipantStats(p, gameFilter)
    }));

    enriched.sort((a, b) => {
      if (gameFilter && gameFilter !== 'all') {
        if (b.stats.completedCount !== a.stats.completedCount) return b.stats.completedCount - a.stats.completedCount;
        if (b.stats.avgPct !== a.stats.avgPct) return b.stats.avgPct - a.stats.avgPct;
        if (b.stats.totalScore !== a.stats.totalScore) return b.stats.totalScore - a.stats.totalScore;
        if (a.stats.totalDuration && b.stats.totalDuration && a.stats.totalDuration !== b.stats.totalDuration) {
          return a.stats.totalDuration - b.stats.totalDuration;
        }
        return (a.participant.name || '').localeCompare(b.participant.name || '');
      }
      if (b.stats.completedCount !== a.stats.completedCount) return b.stats.completedCount - a.stats.completedCount;
      if (b.stats.avgPct !== a.stats.avgPct) return b.stats.avgPct - a.stats.avgPct;
      if (b.stats.totalScore !== a.stats.totalScore) return b.stats.totalScore - a.stats.totalScore;
      if (a.stats.totalDuration && b.stats.totalDuration && a.stats.totalDuration !== b.stats.totalDuration) {
        return a.stats.totalDuration - b.stats.totalDuration;
      }
      return (a.participant.name || '').localeCompare(b.participant.name || '');
    });

    return enriched;
  }

  // =========================================================================
  // DOM INJECTION (FIRST VIEW GATE, PORTAL BANNER, HEADER BUTTON, MODALS)
  // =========================================================================
  function injectDOM() {
    if (document.getElementById('unified-entry-overlay')) return;

    // 1. Add Unified Results Button into Universal Top Header (right before Admin Login)
    const adminBtn = document.getElementById('univ-btn-admin-login');
    if (adminBtn && adminBtn.parentNode) {
      const resBtn = document.createElement('button');
      resBtn.id = 'univ-btn-unified-results';
      resBtn.type = 'button';
      resBtn.onclick = () => openResultsBoard();
      resBtn.title = 'لوحة النتائج والترتيب المباشرة (فردي ومجموعات)';
      resBtn.className = 'hidden px-2.5 sm:px-3.5 py-2 sm:py-2.5 rounded-xl bg-gradient-to-r from-amber-500 via-yellow-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 border-2 border-amber-200 text-xs sm:text-sm font-black transition active:scale-95 shadow-lg cursor-pointer flex items-center gap-1.5 shrink-0';
      resBtn.innerHTML = `
        <span class="text-base sm:text-lg">🏆</span>
        <span class="hidden md:inline" dir="rtl">لوحة النتائج</span>
        <span id="univ-results-count-badge" class="px-1.5 py-0.5 rounded-full bg-slate-950 text-amber-300 text-[10px] font-black leading-none">0</span>
      `;
      adminBtn.parentNode.insertBefore(resBtn, adminBtn);
    }

    // 2. Add Active Player / Group Banner inside #view-portal (top of portal)
    const portalView = document.getElementById('view-portal');
    if (portalView) {
      const banner = document.createElement('div');
      banner.id = 'unified-active-player-banner';
      banner.dir = 'rtl';
      banner.className = 'w-full max-w-[1400px] mx-auto px-4 py-3 rounded-2xl bg-gradient-to-r from-[#031b35] via-[#062d57] to-[#031b35] border-2 border-cyan-400/70 text-white shadow-lg flex flex-wrap items-center justify-between gap-3';
      portalView.insertBefore(banner, portalView.firstChild);
    }

    // 3. Inject First-View Overlay + Supervisor/Shared Results Board + Share QR + Podium Projection
    const wrapper = document.createElement('div');
    wrapper.id = 'unified-session-root';
    wrapper.innerHTML = `
      <!-- ================================================================= -->
      <!-- 1. FIRST VIEW: CHOOSE INDIVIDUAL OR GROUPS + ENTER PARTICIPANT NAMES -->
      <!-- ================================================================= -->
      <div id="unified-entry-overlay" role="dialog" aria-modal="true" aria-labelledby="unified-entry-heading"
           class="fixed inset-0 z-[120] bg-gradient-to-br from-[#020e21]/98 via-[#041d3d]/98 to-[#010a18]/98 backdrop-blur-md flex items-center justify-center p-3 sm:p-6 overflow-y-auto hidden" dir="rtl" lang="ar">
        <div class="w-full max-w-3xl bg-[#041933] border-2 border-cyan-400/70 rounded-[2rem] p-5 sm:p-8 shadow-[0_0_70px_rgba(6,182,212,0.3)] text-white relative my-auto">
          
          <!-- Top Brand + Supervisor Quick Login -->
          <div class="flex flex-wrap items-center justify-between gap-3 pb-4 mb-5 border-b border-cyan-500/30">
            <div class="flex items-center gap-3">
              <img src="assets/ipc-logo.jpg" alt="IPC Logo" onerror="this.src='assets/template.jpg'"
                   class="w-12 h-12 sm:w-14 sm:h-14 rounded-full bg-white p-1 border-2 border-cyan-300 object-contain shadow-lg" />
              <div>
                <div class="text-[11px] font-black uppercase tracking-wider text-cyan-300">IPC TRAINING PUZZLES • 5 MODULES</div>
                <h2 id="unified-entry-heading" class="text-lg sm:text-2xl font-black text-white leading-tight">ألعاب تدريب مكافحة العدوى</h2>
              </div>
            </div>
            <div class="flex items-center gap-2 flex-wrap">
              <button id="entry-shared-results-btn" type="button" onclick="window.IPCUnified.openResultsBoard()"
                      class="hidden px-3.5 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 font-black text-xs shadow-lg transition active:scale-95 cursor-pointer flex items-center gap-1.5">
                <span>🏆</span> <span>عرض لوحة النتائج</span>
              </button>
              <button id="entry-supervisor-btn" type="button" onclick="window.IPCUnified.handleEntrySupervisorClick()"
                      class="px-3.5 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-400/60 font-black text-xs transition active:scale-95 cursor-pointer flex items-center gap-1.5">
                <span>🔐</span> <span id="entry-supervisor-btn-label">دخول المشرف</span>
              </button>
            </div>
          </div>

          <!-- STEP 1: CHOOSE INDIVIDUAL OR GROUPS -->
          <div id="unified-entry-step-1" class="space-y-5">
            <div class="text-center space-y-1">
              <span class="inline-block px-3.5 py-1 rounded-full bg-cyan-500/20 border border-cyan-400/50 text-cyan-200 text-xs font-black">الخطوة 1 من 2 • اختيار نمط اللعب</span>
              <h3 class="text-xl sm:text-2xl font-black text-white pt-1">كيف ترغب في اللعب اليوم؟</h3>
              <p class="text-xs sm:text-sm text-slate-300">اختر اللعب الفردي أو اللعب ضمن مجموعات — يُطبَّق على جميع الألعاب الخمس وتُسجَّل النتائج مباشرة لدى المشرف.</p>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <!-- INDIVIDUAL CARD -->
              <button type="button" onclick="window.IPCUnified.selectMode('individual')"
                      class="group text-right p-5 sm:p-6 rounded-3xl bg-gradient-to-br from-[#06274f] via-[#09356b] to-[#041b38] border-2 border-cyan-400/80 hover:border-cyan-200 shadow-xl hover:shadow-[0_0_30px_rgba(34,211,238,0.45)] transition-all duration-200 hover:-translate-y-1 active:scale-98 cursor-pointer flex flex-col justify-between gap-4">
                <div class="space-y-2.5">
                  <div class="flex items-center justify-between">
                    <span class="w-14 h-14 rounded-2xl bg-cyan-500/25 border-2 border-cyan-300/70 flex items-center justify-center text-3xl shadow-inner group-hover:scale-110 transition-transform">👤</span>
                    <span class="px-2.5 py-1 rounded-full bg-cyan-400/20 text-cyan-200 text-[11px] font-black border border-cyan-300/40">INDIVIDUAL</span>
                  </div>
                  <div>
                    <div class="text-xl sm:text-2xl font-black text-white group-hover:text-cyan-200 transition-colors">لعب فردي</div>
                    <p class="text-xs sm:text-sm text-slate-200/90 leading-relaxed mt-1">
                      مخصص لطالب أو متدرب واحد. أدخل اسمك ثم ابدأ اللعب في أي لعبة من الألعاب الخمس لتسجيل درجتك في لوحة النتائج.
                    </p>
                  </div>
                </div>
                <div class="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-cyan-500 to-teal-500 group-hover:from-cyan-400 group-hover:to-teal-400 text-slate-950 font-black text-sm text-center shadow">
                  اختيار اللعب الفردي ←
                </div>
              </button>

              <!-- GROUP CARD -->
              <button type="button" onclick="window.IPCUnified.selectMode('group')"
                      class="group text-right p-5 sm:p-6 rounded-3xl bg-gradient-to-br from-[#062f2a] via-[#0a443d] to-[#031f1b] border-2 border-emerald-400/80 hover:border-emerald-200 shadow-xl hover:shadow-[0_0_30px_rgba(52,211,153,0.45)] transition-all duration-200 hover:-translate-y-1 active:scale-98 cursor-pointer flex flex-col justify-between gap-4">
                <div class="space-y-2.5">
                  <div class="flex items-center justify-between">
                    <span class="w-14 h-14 rounded-2xl bg-emerald-500/25 border-2 border-emerald-300/70 flex items-center justify-center text-3xl shadow-inner group-hover:scale-110 transition-transform">👥</span>
                    <span class="px-2.5 py-1 rounded-full bg-emerald-400/20 text-emerald-200 text-[11px] font-black border border-emerald-300/40">GROUPS / TEAMS</span>
                  </div>
                  <div>
                    <div class="text-xl sm:text-2xl font-black text-white group-hover:text-emerald-200 transition-colors">لعب مجموعات</div>
                    <p class="text-xs sm:text-sm text-slate-200/90 leading-relaxed mt-1">
                      مخصص لفرق العمل والطلاب في مجموعات. أدخل اسم المجموعة وأسماء الأعضاء وتنافسوا في جميع الألعاب الخمس.
                    </p>
                  </div>
                </div>
                <div class="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-500 group-hover:from-emerald-400 group-hover:to-teal-400 text-slate-950 font-black text-sm text-center shadow">
                  اختيار لعب المجموعات ←
                </div>
              </button>
            </div>

            <div id="entry-bypass-supervisor-row" class="hidden pt-2 text-center">
              <button type="button" onclick="window.IPCUnified.dismissEntryAsSupervisor()"
                      class="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-cyan-200 border border-cyan-500/40 text-xs font-black transition cursor-pointer">
                🏛️ متابعة كمشرف إلى بوابة الألعاب مباشرة
              </button>
            </div>
          </div>

          <!-- STEP 2: ENTER PARTICIPANT / GROUP NAMES -->
          <form id="unified-entry-step-2" class="hidden space-y-4" onsubmit="window.IPCUnified.submitRegistration(event)" novalidate>
            <div class="flex items-center justify-between gap-2">
              <button type="button" onclick="window.IPCUnified.backToModeStep()"
                      class="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 text-xs font-black transition cursor-pointer">
                → تغيير النمط
              </button>
              <span id="unified-entry-step2-badge" class="px-3.5 py-1 rounded-full bg-cyan-500/20 border border-cyan-400/50 text-cyan-200 text-xs font-black">
                الخطوة 2 من 2 • إدخال الاسم
              </span>
            </div>

            <!-- INDIVIDUAL FIELDS -->
            <div id="unified-individual-fields" class="space-y-3.5">
              <div>
                <label for="unified-indiv-name" class="block text-sm font-black text-cyan-100 mb-1.5">اسم المشترك الكامل <span class="text-rose-400">*</span></label>
                <input id="unified-indiv-name" type="text" maxlength="70" autocomplete="name"
                       placeholder="مثال: أحمد محمد العلي"
                       class="w-full px-4 py-3.5 rounded-2xl bg-slate-900/90 border-2 border-cyan-400/60 focus:border-cyan-300 text-white text-sm sm:text-base font-bold outline-none transition" />
              </div>
              <div>
                <label for="unified-indiv-dept" class="block text-xs font-bold text-slate-300 mb-1">القسم / الكلية / التخصص (اختياري)</label>
                <input id="unified-indiv-dept" type="text" maxlength="60"
                       placeholder="مثال: تمريض • العناية المركزة ICU"
                       class="w-full px-4 py-2.5 rounded-2xl bg-slate-900/70 border border-slate-600 focus:border-cyan-400 text-white text-xs sm:text-sm font-semibold outline-none transition" />
              </div>
            </div>

            <!-- GROUP FIELDS -->
            <div id="unified-group-fields" class="hidden space-y-3.5">
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label for="unified-group-name" class="block text-sm font-black text-emerald-100 mb-1.5">اسم المجموعة <span class="text-rose-400">*</span></label>
                  <input id="unified-group-name" type="text" maxlength="60"
                         placeholder="مثال: المجموعة 1 • فريق الوقاية"
                         class="w-full px-4 py-3 rounded-2xl bg-slate-900/90 border-2 border-emerald-400/60 focus:border-emerald-300 text-white text-sm sm:text-base font-bold outline-none transition" />
                </div>
                <div>
                  <label for="unified-group-dept" class="block text-sm font-bold text-slate-300 mb-1.5">القسم / الشعبة (اختياري)</label>
                  <input id="unified-group-dept" type="text" maxlength="60"
                         placeholder="مثال: شعبة أ • قسم الجراحة"
                         class="w-full px-4 py-3 rounded-2xl bg-slate-900/70 border border-slate-600 focus:border-emerald-400 text-white text-sm font-semibold outline-none transition" />
                </div>
              </div>

              <div class="space-y-2">
                <div class="flex items-center justify-between gap-2">
                  <label class="text-sm font-black text-emerald-100">أسماء أعضاء المجموعة <span class="text-rose-400">*</span> <span class="text-[11px] font-medium text-slate-300">(أدخل اسم عضو واحد على الأقل)</span></label>
                  <button type="button" onclick="window.IPCUnified.addMemberInput()"
                          class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black transition active:scale-95 cursor-pointer">
                    ➕ إضافة عضو
                  </button>
                </div>
                <div id="unified-group-members-list" class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-[210px] overflow-y-auto p-1">
                  <!-- Populated dynamically -->
                </div>
              </div>
            </div>

            <div id="unified-entry-error" role="alert" class="hidden p-3 rounded-xl bg-rose-950/80 border border-rose-400 text-rose-200 text-xs font-bold"></div>

            <button type="submit"
                    class="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500 hover:from-emerald-400 hover:to-cyan-400 text-slate-950 font-black text-base shadow-xl transition active:scale-98 cursor-pointer flex items-center justify-center gap-2">
              <span>🚀</span>
              <span id="unified-entry-submit-label">تأكيد والانتقال إلى الألعاب الخمس</span>
            </button>
          </form>
        </div>
      </div>

      <!-- ================================================================= -->
      <!-- 2. UNIFIED SUPERVISOR & SHARED STUDENT RESULTS BOARD MODAL        -->
      <!-- ================================================================= -->
      <div id="unified-results-modal" role="dialog" aria-modal="true" aria-labelledby="unified-results-title"
           class="fixed inset-0 z-[155] bg-slate-950/92 backdrop-blur-md flex items-center justify-center p-2.5 sm:p-5 hidden" dir="rtl" lang="ar">
        <div class="bg-white border-2 border-amber-400 rounded-3xl max-w-6xl w-full p-4 sm:p-6 shadow-2xl relative max-h-[94dvh] flex flex-col gap-3.5 text-slate-900 overflow-hidden">
          
          <!-- Header -->
          <div class="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-200 shrink-0">
            <div class="flex items-center gap-3">
              <div class="w-11 h-11 rounded-2xl bg-gradient-to-tr from-amber-500 to-orange-500 flex items-center justify-center text-2xl text-slate-950 shadow-lg">🏆</div>
              <div>
                <h2 id="unified-results-title" class="text-base sm:text-xl font-black text-slate-900 leading-tight">لوحة النتائج والترتيب المباشرة — جميع الألعاب الخمس</h2>
                <p id="unified-results-subtitle" class="text-[11px] sm:text-xs text-slate-500 font-semibold">متابعة نتائج اللعب الفردي والمجموعات ومشاركتها مع الطلاب</p>
              </div>
            </div>
            <div class="flex items-center gap-2">
              <span id="unified-sync-pill" class="px-2.5 py-1 rounded-full bg-slate-100 border border-slate-300 text-[10px] font-black text-slate-600">جاري الاتصال...</span>
              <button type="button" onclick="window.IPCUnified.closeResultsBoard()" class="w-9 h-9 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-black flex items-center justify-center transition cursor-pointer" aria-label="إغلاق">✕</button>
            </div>
          </div>

          <!-- SUPERVISOR SHARE & ACTION CONTROL BAR -->
          <div id="unified-supervisor-controls" class="hidden p-3.5 rounded-2xl bg-gradient-to-r from-[#041b38] via-[#092b57] to-[#041b38] text-white border border-cyan-400/50 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div class="flex items-center gap-3 flex-wrap">
              <!-- Live Share Toggle -->
              <button id="unified-share-toggle-btn" type="button" onclick="window.IPCUnified.toggleShareWithStudents()"
                      class="px-4 py-2.5 rounded-xl font-black text-xs sm:text-sm shadow-lg transition active:scale-95 cursor-pointer flex items-center gap-2 border-2">
                <span id="unified-share-toggle-icon">🔒</span>
                <span id="unified-share-toggle-text">مشاركة النتائج مع الطلاب: مخفي</span>
              </button>
              <button type="button" onclick="window.IPCUnified.openShareResultsModal()"
                      class="px-3.5 py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white font-black text-xs shadow transition active:scale-95 cursor-pointer flex items-center gap-1.5">
                <span>📲</span> <span>QR ورابط لوحة النتائج</span>
              </button>
              <button type="button" onclick="window.IPCUnified.openProjectionView()"
                      class="px-3.5 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 font-black text-xs shadow transition active:scale-95 cursor-pointer flex items-center gap-1.5">
                <span>🖥️</span> <span>عرض الترتيب على الشاشة</span>
              </button>
            </div>
            <div class="flex items-center gap-2 flex-wrap">
              <button type="button" onclick="window.IPCUnified.exportCSV()"
                      class="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs transition cursor-pointer">📥 CSV</button>
              <button type="button" onclick="window.IPCUnified.refreshNow()"
                      class="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white border border-white/20 font-bold text-xs transition cursor-pointer">🔄 تحديث</button>
              <button type="button" onclick="window.IPCUnified.clearAllResults()"
                      class="px-3 py-2 rounded-xl bg-rose-600/90 hover:bg-rose-500 text-white font-black text-xs transition cursor-pointer">🗑️ تصفير</button>
            </div>
          </div>

          <!-- STUDENT SHARED BANNER (shown when student views shared results) -->
          <div id="unified-student-shared-banner" class="hidden p-3 rounded-2xl bg-emerald-50 border-2 border-emerald-300 text-emerald-900 text-xs font-bold flex flex-wrap items-center justify-between gap-2 shrink-0">
            <span>🎉 قام المشرف بمشاركة لوحة النتائج المباشرة مع الطلاب!</span>
            <button type="button" onclick="window.IPCUnified.refreshNow()" class="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-black text-[11px] cursor-pointer">🔄 تحديث الترتيب</button>
          </div>

          <!-- BODY SCROLL AREA -->
          <div class="flex-1 overflow-y-auto space-y-3.5 pr-0.5">
            
            <!-- KPIs -->
            <div class="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <div class="p-2.5 rounded-2xl bg-slate-50 border border-slate-200 text-center">
                <div class="text-[10px] font-black text-slate-500">إجمالي المشتركين</div>
                <div id="u-kpi-total" class="text-xl font-black text-slate-900">0</div>
              </div>
              <div class="p-2.5 rounded-2xl bg-cyan-50 border border-cyan-200 text-center">
                <div class="text-[10px] font-black text-cyan-700">👤 لعب فردي</div>
                <div id="u-kpi-indiv" class="text-xl font-black text-cyan-900">0</div>
              </div>
              <div class="p-2.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-center">
                <div class="text-[10px] font-black text-emerald-700">👥 مجموعات</div>
                <div id="u-kpi-group" class="text-xl font-black text-emerald-900">0</div>
              </div>
              <div class="p-2.5 rounded-2xl bg-indigo-50 border border-indigo-200 text-center">
                <div class="text-[10px] font-black text-indigo-700">✅ ألعاب مكتملة</div>
                <div id="u-kpi-games" class="text-xl font-black text-indigo-900">0</div>
              </div>
              <div class="p-2.5 rounded-2xl bg-amber-50 border border-amber-200 text-center col-span-2 sm:col-span-1">
                <div class="text-[10px] font-black text-amber-700">📊 متوسط النسبة</div>
                <div id="u-kpi-avg" class="text-xl font-black text-amber-900">0%</div>
              </div>
            </div>

            <!-- FILTERS BAR -->
            <div class="flex flex-wrap items-center justify-between gap-2.5 p-2.5 rounded-2xl bg-slate-100 border border-slate-200">
              <div class="flex items-center gap-1.5 flex-wrap" role="tablist" aria-label="تصفية حسب النمط">
                <button type="button" id="u-filter-mode-all" onclick="window.IPCUnified.setModeFilter('all')" class="px-3 py-1.5 rounded-xl text-xs font-black bg-slate-900 text-white cursor-pointer">الكل</button>
                <button type="button" id="u-filter-mode-individual" onclick="window.IPCUnified.setModeFilter('individual')" class="px-3 py-1.5 rounded-xl text-xs font-black bg-white text-slate-700 border border-slate-300 cursor-pointer">👤 فردي</button>
                <button type="button" id="u-filter-mode-group" onclick="window.IPCUnified.setModeFilter('group')" class="px-3 py-1.5 rounded-xl text-xs font-black bg-white text-slate-700 border border-slate-300 cursor-pointer">👥 مجموعات</button>
              </div>
              <div class="flex items-center gap-2">
                <label for="u-filter-game-select" class="text-xs font-black text-slate-700">اللعبة:</label>
                <select id="u-filter-game-select" onchange="window.IPCUnified.setGameFilter(this.value)"
                        class="px-3 py-1.5 rounded-xl bg-white border border-slate-300 text-xs font-bold text-slate-900">
                  <option value="all">📊 جميع الألعاب الخمس (المجموع الكلي)</option>
                  <option value="puzzle">🧩 1. كسر سلسلة انتقال العدوى</option>
                  <option value="icebreaker">🧊 2. كسر الجليد ومطابقة المفاهيم</option>
                  <option value="guardians">🛡️ 3. درع الوقاية (PPE Challenge)</option>
                  <option value="safe-injection">💉 4. تحدّي الحقن الآمن</option>
                  <option value="bundle-challenge">📦 5. أكمل الحزمة (HAI Bundle)</option>
                </select>
              </div>
            </div>

            <!-- IMPORT RESULT CODE (SUPERVISOR ONLY — FOR STANDALONE / GITHUB PAGES) -->
            <div id="unified-import-code-bar" class="hidden p-3 rounded-2xl bg-indigo-50 border border-indigo-200 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <div class="text-[11px] font-black text-indigo-900 shrink-0">📥 استيراد رمز نتيجة طالب (بدون خادم):</div>
              <input id="unified-import-code-input" type="text" dir="ltr" placeholder="الصق رمز النتيجة (IPCR-... أو IPC1-...)"
                     class="flex-1 px-3 py-2 rounded-xl bg-white border border-indigo-300 text-xs font-mono text-slate-800" />
              <button type="button" onclick="window.IPCUnified.importCode()"
                      class="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-black text-xs shadow transition cursor-pointer shrink-0">➕ إضافة للوحة</button>
            </div>

            <!-- RESPONSIVE LEADERBOARD TABLE -->
            <div class="rounded-2xl border border-slate-200 overflow-x-auto bg-white">
              <table class="w-full text-right text-xs">
                <thead class="bg-slate-100 text-slate-700 font-black">
                  <tr>
                    <th class="p-3 whitespace-nowrap">#</th>
                    <th class="p-3">المشترك / المجموعة</th>
                    <th class="p-3 whitespace-nowrap">النمط</th>
                    <th class="p-3">الألعاب (1–5)</th>
                    <th class="p-3 whitespace-nowrap">النقاط / النسبة</th>
                    <th class="p-3 whitespace-nowrap">الزمن</th>
                    <th id="u-col-actions-th" class="p-3 whitespace-nowrap hidden">إجراء</th>
                  </tr>
                </thead>
                <tbody id="unified-results-tbody" class="divide-y divide-slate-100">
                  <tr><td colspan="7" class="p-8 text-center text-slate-400 font-bold">لا توجد نتائج مسجلة بعد</td></tr>
                </tbody>
              </table>
            </div>

          </div>
        </div>
      </div>

      <!-- ================================================================= -->
      <!-- 3. SHARE RESULTS QR & LINK MODAL                                  -->
      <!-- ================================================================= -->
      <div id="unified-share-qr-modal" role="dialog" aria-modal="true"
           class="fixed inset-0 z-[165] bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-4 hidden" dir="rtl" lang="ar">
        <div class="bg-white border-2 border-cyan-400 rounded-3xl max-w-md w-full p-6 shadow-2xl text-center space-y-4 text-slate-900">
          <div class="flex items-center justify-between border-b border-slate-200 pb-3">
            <div class="text-right">
              <h3 class="text-base sm:text-lg font-black text-slate-900">📲 مشاركة لوحة النتائج مع الطلاب</h3>
              <p id="unified-share-qr-sub" class="text-[11px] font-bold text-cyan-700">امسح الرمز أو انسخ الرابط لعرض الترتيب</p>
            </div>
            <button type="button" onclick="document.getElementById('unified-share-qr-modal').classList.add('hidden')" class="w-8 h-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-black cursor-pointer">✕</button>
          </div>
          <div id="unified-share-qr-box" class="flex justify-center p-4 bg-white rounded-2xl border-2 border-slate-200 shadow-inner"></div>
          <input id="unified-share-url-input" type="text" readonly dir="ltr" class="w-full px-3 py-2 rounded-xl bg-slate-100 border border-slate-300 text-[11px] font-mono text-slate-700 text-left" />
          <div class="flex items-center gap-2">
            <button type="button" onclick="window.IPCUnified.copyShareResultsUrl()" class="flex-1 py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white font-black text-xs transition cursor-pointer">📋 نسخ الرابط</button>
            <button type="button" onclick="window.IPCUnified.whatsappShareResults()" class="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs transition cursor-pointer">💬 مشاركة واتساب</button>
          </div>
        </div>
      </div>

      <!-- ================================================================= -->
      <!-- 4. FULLSCREEN CLASSROOM PODIUM & LEADERBOARD PROJECTION           -->
      <!-- ================================================================= -->
      <div id="unified-projection-overlay" class="fixed inset-0 z-[100001] bg-gradient-to-br from-[#020c1f] via-[#072147] to-[#021024] text-white flex flex-col p-4 sm:p-8 overflow-y-auto hidden" dir="rtl" lang="ar">
        <div class="max-w-6xl w-full mx-auto flex flex-col gap-5 flex-1">
          <div class="flex flex-wrap items-center justify-between gap-3 border-b border-cyan-500/30 pb-4">
            <div class="flex items-center gap-3">
              <span class="w-12 h-12 rounded-2xl bg-amber-500/20 border-2 border-amber-400 flex items-center justify-center text-2xl shadow-lg">🏆</span>
              <div>
                <h2 class="text-xl sm:text-3xl font-black text-white">لوحة أبطال مكافحة العدوى — الترتيب المباشر</h2>
                <p id="unified-proj-sub" class="text-xs sm:text-sm text-cyan-300 font-bold">جميع الألعاب الخمس • فردي ومجموعات</p>
              </div>
            </div>
            <div class="flex items-center gap-2">
              <button type="button" onclick="window.IPCUnified.refreshNow()" class="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white border border-white/20 text-xs font-black cursor-pointer">🔄 تحديث</button>
              <button type="button" onclick="document.getElementById('unified-projection-overlay').classList.add('hidden')" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs sm:text-sm font-black cursor-pointer">✕ إغلاق العرض</button>
            </div>
          </div>

          <!-- Top 3 Podium -->
          <div id="unified-proj-podium" class="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end"></div>

          <!-- Remaining Ranked List -->
          <div id="unified-proj-list" class="grid grid-cols-1 md:grid-cols-2 gap-3 pb-4"></div>
        </div>
      </div>

      <!-- ================================================================= -->
      <!-- 5. FLOATING COMPLETION BAR (AFTER FINISHING ANY OF THE 5 GAMES)   -->
      <!-- ================================================================= -->
      <div id="unified-completion-toast" class="fixed bottom-4 left-1/2 -translate-x-1/2 z-[140] w-[94%] max-w-xl rounded-2xl bg-[#041d3d]/95 backdrop-blur-md border-2 border-emerald-400 p-3.5 shadow-2xl text-white hidden" dir="rtl" lang="ar"></div>
    `;
    document.body.appendChild(wrapper);
  }

  // =========================================================================
  // ENTRY GATE LOGIC (STEP 1 MODE -> STEP 2 NAMES -> PORTAL)
  // =========================================================================
  function openEntryGate(preselectMode) {
    injectDOM();
    const overlay = document.getElementById('unified-entry-overlay');
    if (!overlay) return;
    if (preselectMode === 'individual' || preselectMode === 'group') {
      selectMode(preselectMode);
    } else {
      state.entryStep = 1;
      document.getElementById('unified-entry-step-1').classList.remove('hidden');
      document.getElementById('unified-entry-step-2').classList.add('hidden');
    }
    updateEntrySupervisorUI();
    overlay.classList.remove('hidden');
  }

  function closeEntryGate() {
    const overlay = document.getElementById('unified-entry-overlay');
    if (overlay) overlay.classList.add('hidden');
  }

  function updateEntrySupervisorUI() {
    const isSup = isSupervisorAuthed();
    const bypassRow = document.getElementById('entry-bypass-supervisor-row');
    const supLbl = document.getElementById('entry-supervisor-btn-label');
    const sharedBtn = document.getElementById('entry-shared-results-btn');
    if (bypassRow) bypassRow.classList.toggle('hidden', !isSup);
    if (supLbl) supLbl.textContent = isSup ? '🏆 فتح لوحة النتائج (مشرف)' : 'دخول المشرف';
    if (sharedBtn) sharedBtn.classList.toggle('hidden', !(!isSup && state.db.resultsShared));
  }

  function handleEntrySupervisorClick() {
    if (isSupervisorAuthed()) {
      closeEntryGate();
      openResultsBoard();
      return;
    }
    if (typeof window.promptTrainerUnlock === 'function') {
      const ok = window.promptTrainerUnlock();
      if (ok) {
        updateEntrySupervisorUI();
        refreshAllUI();
        closeEntryGate();
        openResultsBoard();
      }
    }
  }

  function dismissEntryAsSupervisor() {
    closeEntryGate();
    if (typeof window.switchMainView === 'function') window.switchMainView('portal');
  }

  function selectMode(mode) {
    state.selectedMode = mode === 'group' ? 'group' : 'individual';
    state.entryStep = 2;

    document.getElementById('unified-entry-step-1').classList.add('hidden');
    document.getElementById('unified-entry-step-2').classList.remove('hidden');
    document.getElementById('unified-entry-error').classList.add('hidden');

    const indivFields = document.getElementById('unified-individual-fields');
    const groupFields = document.getElementById('unified-group-fields');
    const badge = document.getElementById('unified-entry-step2-badge');
    const submitLbl = document.getElementById('unified-entry-submit-label');

    if (state.selectedMode === 'individual') {
      indivFields.classList.remove('hidden');
      groupFields.classList.add('hidden');
      badge.textContent = 'الخطوة 2 من 2 • 👤 بيانات اللعب الفردي';
      submitLbl.textContent = 'تأكيد الاسم والبدء في الألعاب الخمس';
      const inp = document.getElementById('unified-indiv-name');
      if (inp) {
        if (state.participant && state.participant.mode === 'individual') inp.value = state.participant.name || '';
        setTimeout(() => inp.focus(), 50);
      }
    } else {
      indivFields.classList.add('hidden');
      groupFields.classList.remove('hidden');
      badge.textContent = 'الخطوة 2 من 2 • 👥 بيانات المجموعة والأعضاء';
      submitLbl.textContent = 'تأكيد المجموعة والبدء في الألعاب الخمس';
      const list = document.getElementById('unified-group-members-list');
      if (list && list.children.length === 0) {
        addMemberInput('');
        addMemberInput('');
        addMemberInput('');
      }
      const gInp = document.getElementById('unified-group-name');
      if (gInp) setTimeout(() => gInp.focus(), 50);
    }
  }

  function backToModeStep() {
    state.entryStep = 1;
    document.getElementById('unified-entry-step-1').classList.remove('hidden');
    document.getElementById('unified-entry-step-2').classList.add('hidden');
  }

  function addMemberInput(defaultVal) {
    const list = document.getElementById('unified-group-members-list');
    if (!list) return;
    if (list.children.length >= 12) {
      notifyToast('الحد الأقصى', 'يمكن إضافة حتى 12 عضوًا في المجموعة الواحدة.', 'amber');
      return;
    }
    const idx = list.children.length + 1;
    const row = document.createElement('div');
    row.className = 'flex items-center gap-1.5';
    row.innerHTML = `
      <input type="text" maxlength="55" value="${esc(defaultVal || '')}" placeholder="اسم العضو ${idx}"
             class="unified-member-input flex-1 px-3.5 py-2.5 rounded-xl bg-slate-900/90 border border-emerald-400/50 focus:border-emerald-300 text-white text-xs sm:text-sm font-bold outline-none" />
      ${idx > 1 ? `<button type="button" onclick="this.parentElement.remove()" title="حذف" class="w-8 h-9 rounded-xl bg-rose-950/70 hover:bg-rose-800 text-rose-200 text-xs font-black cursor-pointer shrink-0">✕</button>` : ''}
    `;
    list.appendChild(row);
  }

  async function submitRegistration(ev) {
    if (ev) ev.preventDefault();
    const errBox = document.getElementById('unified-entry-error');
    const showErr = (msg) => {
      if (errBox) {
        errBox.textContent = msg;
        errBox.classList.remove('hidden');
      }
    };
    if (errBox) errBox.classList.add('hidden');

    let participant = null;
    if (state.selectedMode === 'individual') {
      const name = (document.getElementById('unified-indiv-name').value || '').trim();
      const dept = (document.getElementById('unified-indiv-dept').value || '').trim();
      if (name.length < 2) {
        showErr('يرجى إدخال اسم المشترك الكامل (حرفين على الأقل).');
        return;
      }
      participant = {
        id: genId('ind'),
        mode: 'individual',
        name,
        department: dept,
        members: [],
        registeredAt: new Date().toISOString()
      };
    } else {
      const gName = (document.getElementById('unified-group-name').value || '').trim();
      const dept = (document.getElementById('unified-group-dept').value || '').trim();
      const memberInputs = Array.from(document.querySelectorAll('.unified-member-input'));
      const members = memberInputs.map(i => (i.value || '').trim()).filter(Boolean);
      if (gName.length < 2) {
        showErr('يرجى إدخال اسم المجموعة قبل المتابعة.');
        return;
      }
      if (members.length === 0) {
        showErr('يرجى إدخال اسم عضو واحد على الأقل داخل المجموعة.');
        return;
      }
      participant = {
        id: genId('grp'),
        mode: 'group',
        name: gName,
        department: dept,
        members,
        registeredAt: new Date().toISOString()
      };
    }

    saveActiveParticipant(participant);
    upsertLocalParticipant(participant);
    pushRegisterToServer(participant);

    closeEntryGate();
    if (typeof window.switchMainView === 'function') {
      window.switchMainView('portal');
    }
    refreshAllUI();
    notifyToast(
      participant.mode === 'group' ? '👥 تم تسجيل المجموعة بنجاح!' : '👤 مرحبًا بك في التحدي!',
      `تم تسجيل «${participant.name}». اختر أي لعبة من الألعاب الخمس للبدء!`,
      'emerald'
    );
  }

  // =========================================================================
  // RECORD PROGRESS & COMPLETION ACROSS ALL 5 GAMES
  // =========================================================================
  function ensureParticipantBeforeRecord() {
    if (state.participant) return state.participant;
    // Fallback if Supervisor or direct link user plays without registering
    const fallbackName = (window.soloStudentState && window.soloStudentState.studentName)
      || (typeof window.teams !== 'undefined' && window.teams[window.currentTeamIndex || 0] && window.teams[window.currentTeamIndex || 0].name)
      || 'مشترك';
    const p = {
      id: genId('auto'),
      mode: 'individual',
      name: fallbackName,
      department: '',
      members: [],
      registeredAt: new Date().toISOString()
    };
    saveActiveParticipant(p);
    upsertLocalParticipant(p);
    pushRegisterToServer(p);
    return p;
  }

  function recordProgress(gameId, payload) {
    if (!GAMES_META[gameId] || !state.participant) return;
    const entry = upsertLocalGameRecord(state.participant, gameId, payload || {}, 'in_progress');
    pushGameToServer(state.participant, entry);
    refreshAllUI();
  }

  function recordCompletion(gameId, payload) {
    if (!GAMES_META[gameId]) return;
    const p = ensureParticipantBeforeRecord();
    const entry = upsertLocalGameRecord(p, gameId, payload || {}, 'completed');
    pushGameToServer(p, entry);
    refreshAllUI();
    showCompletionFloatingBar(p, entry);
  }

  function showCompletionFloatingBar(participant, entry) {
    const bar = document.getElementById('unified-completion-toast');
    if (!bar) return;
    const gMeta = GAMES_META[entry.gameId] || { icon: '🎮', titleAr: entry.gameId };
    const code = encodeResultCode(participant, entry);
    const canViewBoard = isSupervisorAuthed() || state.db.resultsShared;

    bar.innerHTML = `
      <div class="flex items-start justify-between gap-2 mb-2">
        <div class="flex items-center gap-2">
          <span class="text-2xl">${gMeta.icon}</span>
          <div>
            <div class="text-xs sm:text-sm font-black text-emerald-300">✅ تم تسجيل نتيجتك في لوحة النتائج!</div>
            <div class="text-[11px] text-slate-200 font-bold">
              ${esc(participant.name)} • ${esc(gMeta.titleAr)} • <span class="text-amber-300">${entry.score}/${entry.maxScore} (${entry.percentage}%)</span>
            </div>
          </div>
        </div>
        <button type="button" onclick="document.getElementById('unified-completion-toast').classList.add('hidden')" class="text-slate-300 hover:text-white text-sm font-black px-1.5 cursor-pointer">✕</button>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button type="button" onclick="document.getElementById('unified-completion-toast').classList.add('hidden'); if(typeof switchMainView==='function') switchMainView('portal');"
                class="px-3.5 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white font-black text-xs transition cursor-pointer">
          🏛️ العودة للألعاب الخمس
        </button>
        ${canViewBoard ? `
          <button type="button" onclick="document.getElementById('unified-completion-toast').classList.add('hidden'); window.IPCUnified.openResultsBoard();"
                  class="px-3.5 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 font-black text-xs transition cursor-pointer">
            🏆 عرض لوحة النتائج
          </button>
        ` : ''}
        ${(!state.serverOnline && code) ? `
          <button type="button" onclick="window.IPCUnified.copyLatestCode('${code.replace(/'/g, "\\'")}')"
                  class="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-black text-xs transition cursor-pointer">
            📋 نسخ رمز النتيجة للمشرف
          </button>
        ` : ''}
      </div>
    `;
    bar.classList.remove('hidden');
  }

  // =========================================================================
  // PORTAL BANNER & HEADER UI SYNC
  // =========================================================================
  function renderPortalBanner() {
    const banner = document.getElementById('unified-active-player-banner');
    if (!banner) return;

    const isSup = isSupervisorAuthed();
    const p = state.participant;
    const liveP = p ? (state.db.participants.find(x => x.id === p.id) || p) : null;
    const stats = liveP ? computeParticipantStats(liveP, 'all') : null;
    const canViewBoard = isSup || state.db.resultsShared;

    if (!p) {
      banner.innerHTML = `
        <div class="flex items-center gap-2.5">
          <span class="w-10 h-10 rounded-xl bg-cyan-500/20 border border-cyan-400/60 flex items-center justify-center text-xl">🎮</span>
          <div>
            <div class="text-xs sm:text-sm font-black text-white">لم يتم اختيار نمط اللعب بعد (فردي أو مجموعات)</div>
            <div class="text-[11px] text-cyan-200">اختر النمط وأدخل الاسم لتسجيل نتائجك في جميع الألعاب الخمس.</div>
          </div>
        </div>
        <div class="flex items-center gap-2 flex-wrap">
          <button type="button" onclick="window.IPCUnified.openEntryGate()" class="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 font-black text-xs shadow cursor-pointer">
            👤👥 اختيار فردي / مجموعات
          </button>
          ${canViewBoard ? `
            <button type="button" onclick="window.IPCUnified.openResultsBoard()" class="px-4 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 font-black text-xs shadow cursor-pointer">
              🏆 لوحة النتائج (${state.db.participants.length})
            </button>
          ` : ''}
        </div>
      `;
    } else {
      const modeBadge = p.mode === 'group'
        ? `<span class="px-2.5 py-0.5 rounded-full bg-emerald-500/25 border border-emerald-400 text-emerald-200 text-[11px] font-black">👥 لعب مجموعات</span>`
        : `<span class="px-2.5 py-0.5 rounded-full bg-cyan-500/25 border border-cyan-400 text-cyan-200 text-[11px] font-black">👤 لعب فردي</span>`;
      const membersLine = (p.mode === 'group' && p.members && p.members.length > 0)
        ? `<div class="text-[11px] text-emerald-200/90 font-semibold mt-0.5">الأعضاء: ${p.members.map(esc).join(' • ')}</div>`
        : (p.department ? `<div class="text-[11px] text-cyan-200/80 font-semibold mt-0.5">${esc(p.department)}</div>` : '');

      banner.innerHTML = `
        <div class="flex items-center gap-3">
          <span class="w-11 h-11 rounded-2xl ${p.mode === 'group' ? 'bg-emerald-500/25 border-emerald-400' : 'bg-cyan-500/25 border-cyan-400'} border-2 flex items-center justify-center text-2xl shrink-0">
            ${p.mode === 'group' ? '👥' : '👤'}
          </span>
          <div>
            <div class="flex items-center gap-2 flex-wrap">
              ${modeBadge}
              <span class="text-sm sm:text-base font-black text-white">${esc(p.name)}</span>
              <span class="px-2 py-0.5 rounded-full bg-white/10 border border-white/20 text-[11px] font-black text-amber-300">
                ✅ ${stats ? stats.completedCount : 0} / 5 ألعاب ${stats && stats.completedCount > 0 ? `• ${stats.avgPct}%` : ''}
              </span>
            </div>
            ${membersLine}
          </div>
        </div>
        <div class="flex items-center gap-2 flex-wrap">
          ${canViewBoard ? `
            <button type="button" onclick="window.IPCUnified.openResultsBoard()" class="px-3.5 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 font-black text-xs shadow-lg transition active:scale-95 cursor-pointer flex items-center gap-1.5">
              <span>🏆</span> <span>${isSup ? 'لوحة النتائج (المشرف)' : 'عرض لوحة النتائج (مشاركة المشرف)'}</span>
            </button>
          ` : ''}
          <button type="button" onclick="window.IPCUnified.openEntryGate()" class="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-cyan-100 border border-cyan-400/50 font-black text-xs transition active:scale-95 cursor-pointer">
            🔄 تغيير المشترك / النمط
          </button>
        </div>
      `;
    }

    // Update completion badges on each of the 5 portal cards
    const cardSelectors = [
      { id: 'puzzle',           match: "switchMainView('puzzle')" },
      { id: 'icebreaker',       match: "switchMainView('icebreaker')" },
      { id: 'guardians',        match: "switchMainView('guardians')" },
      { id: 'safe-injection',   match: "switchMainView('safe-injection')" },
      { id: 'bundle-challenge', match: "switchMainView('bundle-challenge')" }
    ];
    cardSelectors.forEach(c => {
      const card = document.querySelector(`#view-portal [onclick*="${c.match}"]`);
      if (!card) return;
      let pill = card.querySelector('.unified-card-status-pill');
      const gRec = liveP && liveP.games ? liveP.games[c.id] : null;
      if (gRec && gRec.status === 'completed') {
        if (!pill) {
          pill = document.createElement('span');
          pill.className = 'unified-card-status-pill px-2 py-0.5 rounded-full bg-emerald-500/25 border border-emerald-300 text-emerald-200 text-[10px] font-black whitespace-nowrap shrink-0';
          const badgeRow = card.querySelector('.card-badge-row');
          if (badgeRow) badgeRow.appendChild(pill);
        }
        pill.textContent = `✅ مكتمل ${gRec.percentage}%`;
      } else if (pill) {
        pill.remove();
      }
    });
  }

  function updateHeaderResultsButton() {
    const btn = document.getElementById('univ-btn-unified-results');
    const countBadge = document.getElementById('univ-results-count-badge');
    if (!btn) return;
    const isSup = isSupervisorAuthed();
    const visible = isSup || state.db.resultsShared;
    btn.classList.toggle('hidden', !visible);
    if (countBadge) countBadge.textContent = String((state.db.participants || []).length);
  }

  // =========================================================================
  // RESULTS BOARD RENDERING & SUPERVISOR ACTIONS
  // =========================================================================
  function openResultsBoard() {
    injectDOM();
    const isSup = isSupervisorAuthed();
    if (!isSup && !state.db.resultsShared && !state.snapshotMode) {
      notifyToast('🔒 لوحة النتائج مخفية', 'لم يقم المشرف بمشاركة لوحة النتائج مع الطلاب بعد.', 'amber');
      return;
    }
    const modal = document.getElementById('unified-results-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    fetchStateFromServer();
    renderResultsBoard();
  }

  function closeResultsBoard() {
    const modal = document.getElementById('unified-results-modal');
    if (modal) modal.classList.add('hidden');
  }

  function setModeFilter(mode) {
    state.filterMode = mode;
    ['all', 'individual', 'group'].forEach(k => {
      const b = document.getElementById(`u-filter-mode-${k}`);
      if (!b) return;
      b.className = (k === mode)
        ? 'px-3 py-1.5 rounded-xl text-xs font-black bg-slate-900 text-white shadow cursor-pointer'
        : 'px-3 py-1.5 rounded-xl text-xs font-black bg-white text-slate-700 border border-slate-300 hover:bg-slate-50 cursor-pointer';
    });
    renderResultsBoard();
  }

  function setGameFilter(gameId) {
    state.filterGame = gameId || 'all';
    renderResultsBoard();
  }

  function renderResultsBoard() {
    const modal = document.getElementById('unified-results-modal');
    if (!modal || modal.classList.contains('hidden')) return;

    const isSup = isSupervisorAuthed() && !state.snapshotMode;
    const supControls = document.getElementById('unified-supervisor-controls');
    const studentBanner = document.getElementById('unified-student-shared-banner');
    const importBar = document.getElementById('unified-import-code-bar');
    const actionsTh = document.getElementById('u-col-actions-th');
    const syncPill = document.getElementById('unified-sync-pill');

    if (supControls) supControls.classList.toggle('hidden', !isSup);
    if (studentBanner) studentBanner.classList.toggle('hidden', isSup);
    if (importBar) importBar.classList.toggle('hidden', !isSup);
    if (actionsTh) actionsTh.classList.toggle('hidden', !isSup);

    if (syncPill) {
      if (state.snapshotMode) {
        syncPill.className = 'px-2.5 py-1 rounded-full bg-amber-100 border border-amber-300 text-[10px] font-black text-amber-900';
        syncPill.textContent = 'نسخة نتائج مشاركة من المشرف';
      } else if (state.serverOnline) {
        syncPill.className = 'px-2.5 py-1 rounded-full bg-emerald-100 border border-emerald-300 text-[10px] font-black text-emerald-800';
        syncPill.textContent = 'مزامنة مباشرة (LAN)';
      } else {
        syncPill.className = 'px-2.5 py-1 rounded-full bg-indigo-100 border border-indigo-300 text-[10px] font-black text-indigo-800';
        syncPill.textContent = 'وضع محلي / مستقل';
      }
    }

    // Update Share Toggle button appearance
    const shareBtn = document.getElementById('unified-share-toggle-btn');
    const shareIcon = document.getElementById('unified-share-toggle-icon');
    const shareText = document.getElementById('unified-share-toggle-text');
    if (shareBtn && shareIcon && shareText) {
      if (state.db.resultsShared) {
        shareBtn.className = 'px-4 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs sm:text-sm shadow-lg transition active:scale-95 cursor-pointer flex items-center gap-2 border-2 border-emerald-200';
        shareIcon.textContent = '📢';
        shareText.textContent = 'مشاركة النتائج مع الطلاب: مفعل للطلاب ✅';
      } else {
        shareBtn.className = 'px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-200 font-black text-xs sm:text-sm shadow-lg transition active:scale-95 cursor-pointer flex items-center gap-2 border-2 border-amber-400/50';
        shareIcon.textContent = '🔒';
        shareText.textContent = 'مشاركة النتائج مع الطلاب: مخفي (اضغط للمشاركة)';
      }
    }

    // KPIs (overall across all participants)
    const allP = state.db.participants || [];
    const indivCount = allP.filter(p => p.mode === 'individual').length;
    const groupCount = allP.filter(p => p.mode === 'group').length;
    let totalCompletedGames = 0;
    let pctSum = 0;
    let pctCount = 0;
    allP.forEach(p => {
      GAME_ORDER.forEach(gid => {
        const g = p.games && p.games[gid];
        if (g && g.status === 'completed') {
          totalCompletedGames++;
          pctSum += Number(g.percentage) || 0;
          pctCount++;
        }
      });
    });
    const overallAvg = pctCount > 0 ? Math.round(pctSum / pctCount) : 0;

    document.getElementById('u-kpi-total').textContent = String(allP.length);
    document.getElementById('u-kpi-indiv').textContent = String(indivCount);
    document.getElementById('u-kpi-group').textContent = String(groupCount);
    document.getElementById('u-kpi-games').textContent = String(totalCompletedGames);
    document.getElementById('u-kpi-avg').textContent = `${overallAvg}%`;

    // Filtered Ranked Table
    const ranked = getFilteredRankedParticipants(state.filterMode, state.filterGame);
    const tbody = document.getElementById('unified-results-tbody');
    if (!tbody) return;

    if (ranked.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${isSup ? 7 : 6}" class="p-8 text-center text-slate-400 font-bold">لا توجد نتائج مطابقة لهذا الفلتر بعد.</td></tr>`;
      return;
    }

    tbody.innerHTML = ranked.map((row, idx) => {
      const p = row.participant;
      const st = row.stats;
      const isMe = state.participant && state.participant.id === p.id;
      const rankBadge = idx === 0 ? '🥇' : (idx === 1 ? '🥈' : (idx === 2 ? '🥉' : `#${idx + 1}`));
      const modePill = p.mode === 'group'
        ? `<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300 text-[10px] font-black">👥 مجموعة</span>`
        : `<span class="px-2 py-0.5 rounded-full bg-cyan-100 text-cyan-800 border border-cyan-300 text-[10px] font-black">👤 فردي</span>`;

      const membersHtml = (p.mode === 'group' && p.members && p.members.length > 0)
        ? `<div class="text-[10px] text-slate-500 font-semibold mt-0.5">${p.members.map(esc).join(' • ')}</div>`
        : (p.department ? `<div class="text-[10px] text-slate-500 font-medium mt-0.5">${esc(p.department)}</div>` : '');

      const gamePillsHtml = GAME_ORDER.map(gid => {
        const gm = GAMES_META[gid];
        const g = p.games && p.games[gid];
        const highlight = state.filterGame === gid ? 'ring-2 ring-amber-400' : '';
        if (g && g.status === 'completed') {
          return `<span title="${gm.titleAr}: ${g.score}/${g.maxScore} (${g.percentage}%)" class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-lg bg-emerald-100 text-emerald-900 border border-emerald-300 text-[10px] font-black ${highlight}">${gm.icon}${g.percentage}%</span>`;
        }
        if (g && g.status === 'in_progress') {
          return `<span title="${gm.titleAr}: قيد اللعب" class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-lg bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-bold ${highlight}">${gm.icon}⏳</span>`;
        }
        return `<span title="${gm.titleAr}: لم تبدأ" class="inline-flex items-center px-1.5 py-0.5 rounded-lg bg-slate-100 text-slate-400 border border-slate-200 text-[10px] ${highlight}">${gm.num}</span>`;
      }).join(' ');

      const barColor = st.avgPct >= 80 ? 'bg-emerald-500' : (st.avgPct >= 50 ? 'bg-amber-500' : 'bg-cyan-500');

      return `
        <tr class="${isMe ? 'bg-cyan-50/80' : 'hover:bg-slate-50'} transition-colors">
          <td class="p-3 font-black text-base text-center whitespace-nowrap">${rankBadge}</td>
          <td class="p-3">
            <div class="font-black text-slate-900 flex items-center gap-1.5 flex-wrap">
              <span>${esc(p.name)}</span>
              ${isMe ? `<span class="px-1.5 py-0.5 rounded bg-cyan-600 text-white text-[9px] font-black">أنت</span>` : ''}
            </div>
            ${membersHtml}
          </td>
          <td class="p-3 whitespace-nowrap">${modePill}</td>
          <td class="p-3"><div class="flex items-center gap-1 flex-wrap">${gamePillsHtml}</div></td>
          <td class="p-3 whitespace-nowrap">
            <div class="flex items-center gap-2">
              <span class="font-black text-slate-900">${st.totalScore}</span>
              <span class="text-[11px] font-black ${st.avgPct >= 80 ? 'text-emerald-700' : 'text-indigo-700'}">(${st.avgPct}%)</span>
            </div>
            <div class="w-24 h-1.5 rounded-full bg-slate-200 mt-1 overflow-hidden">
              <div class="h-full ${barColor}" style="width:${st.avgPct}%"></div>
            </div>
          </td>
          <td class="p-3 font-mono font-bold text-slate-600 whitespace-nowrap">${formatDuration(st.totalDuration)}</td>
          ${isSup ? `
            <td class="p-3 whitespace-nowrap">
              <button type="button" onclick="window.IPCUnified.deleteParticipant('${esc(p.id)}')" title="حذف هذا السجل"
                      class="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-black cursor-pointer">🗑️</button>
            </td>
          ` : ''}
        </tr>
      `;
    }).join('');
  }

  async function toggleShareWithStudents() {
    if (!isSupervisorAuthed()) return;
    const nextVal = !state.db.resultsShared;
    state.db.resultsShared = nextVal;

    const localDb = loadLocalDb();
    localDb.resultsShared = nextVal;
    saveLocalDb(localDb);

    if (state.serverOnline) {
      try {
        await fetch('/api/results/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ shared: nextVal })
        });
      } catch (e) {}
    }

    refreshAllUI();
    notifyToast(
      nextVal ? '📢 تمت مشاركة لوحة النتائج مع الطلاب' : '🔒 تم إخفاء لوحة النتائج عن الطلاب',
      nextVal ? 'يمكن للطلاب الآن رؤية الترتيب المباشر من أجهزتهم أو عبر رابط/QR المشاركة.' : 'النتائج الآن مرئية للمشرف فقط.',
      nextVal ? 'emerald' : 'slate'
    );
  }

  function buildShareResultsUrl() {
    let base = '';
    if (state.serverOnline && state.serverLanOrigin) {
      base = state.serverLanOrigin.replace(/\/+$/, '') + '/index.html';
      return `${base}?view=results`;
    }
    if (window.location.protocol.startsWith('http')) {
      base = window.location.origin + window.location.pathname;
      if (base.endsWith('/')) base += 'index.html';
    } else {
      base = (localStorage.getItem('ipc_custom_host_url') || 'https://hammamrjoup.github.io/IPC-Puzzles-student-/').replace(/\/+$/, '') + '/index.html';
    }
    // Embed compact snapshot for offline / GitHub Pages sharing (top 20)
    const ranked = getFilteredRankedParticipants(state.filterMode, 'all').slice(0, 20);
    const snap = {
      ts: new Date().toISOString(),
      p: ranked.map(r => ({
        i: r.participant.id,
        m: r.participant.mode === 'group' ? 'g' : 'i',
        n: r.participant.name,
        mb: (r.participant.members || []).slice(0, 8),
        g: Object.keys(r.participant.games || {}).reduce((acc, k) => {
          const gv = r.participant.games[k];
          if (gv) acc[k] = { s: gv.status === 'completed' ? 1 : 0, sc: gv.score, ms: gv.maxScore, pc: gv.percentage, d: gv.durationSeconds };
          return acc;
        }, {})
      }))
    };
    const encoded = encodeB64Json(snap);
    return `${base}?resultsSnapshot=${encoded}`;
  }

  async function openShareResultsModal() {
    if (!state.db.resultsShared && isSupervisorAuthed()) {
      await toggleShareWithStudents();
    }
    const modal = document.getElementById('unified-share-qr-modal');
    const qrBox = document.getElementById('unified-share-qr-box');
    const urlInp = document.getElementById('unified-share-url-input');
    const sub = document.getElementById('unified-share-qr-sub');
    if (!modal || !qrBox || !urlInp) return;

    const url = buildShareResultsUrl();
    urlInp.value = url;
    if (sub) {
      sub.textContent = state.serverOnline
        ? 'رابط مباشر على شبكة الواي فاي — يتحدث تلقائيًا للطلاب'
        : 'رابط لقطة نتائج مباشرة — يعمل على أي هاتف بدون خادم';
    }
    qrBox.innerHTML = '';
    if (typeof window.QRCode === 'function') {
      try {
        new window.QRCode(qrBox, {
          text: url,
          width: 220,
          height: 220,
          colorDark: '#021329',
          colorLight: '#ffffff',
          correctLevel: window.QRCode.CorrectLevel.L
        });
      } catch (e) {
        qrBox.innerHTML = `<div class="p-4 text-xs text-amber-800 font-bold">الرابط طويل جدًا للباركود — استخدم زر «نسخ الرابط» أو «مشاركة واتساب» أدناه.</div>`;
      }
    }
    modal.classList.remove('hidden');
  }

  function copyShareResultsUrl() {
    const inp = document.getElementById('unified-share-url-input');
    if (inp && inp.value) copyStr(inp.value);
  }

  function whatsappShareResults() {
    const inp = document.getElementById('unified-share-url-input');
    if (!inp || !inp.value) return;
    const msg = encodeURIComponent(`🏆 لوحة نتائج ألعاب تدريب مكافحة العدوى:\n${inp.value}`);
    window.open(`https://wa.me/?text=${msg}`, '_blank');
  }

  function openProjectionView() {
    const overlay = document.getElementById('unified-projection-overlay');
    if (!overlay) return;
    renderProjectionView();
    overlay.classList.remove('hidden');
  }

  function renderProjectionView() {
    const overlay = document.getElementById('unified-projection-overlay');
    if (!overlay) return;
    const ranked = getFilteredRankedParticipants(state.filterMode, state.filterGame);
    const sub = document.getElementById('unified-proj-sub');
    const podium = document.getElementById('unified-proj-podium');
    const list = document.getElementById('unified-proj-list');

    const modeTxt = state.filterMode === 'individual' ? 'اللعب الفردي' : (state.filterMode === 'group' ? 'لعب المجموعات' : 'فردي ومجموعات');
    const gameTxt = state.filterGame === 'all' ? 'جميع الألعاب الخمس' : (GAMES_META[state.filterGame] ? GAMES_META[state.filterGame].titleAr : state.filterGame);
    if (sub) sub.textContent = `${gameTxt} • ${modeTxt} • إجمالي المشاركين: ${ranked.length}`;

    if (ranked.length === 0) {
      podium.innerHTML = `<div class="col-span-3 p-10 rounded-3xl bg-white/5 border border-white/15 text-center text-slate-300 font-bold">لا توجد نتائج مسجلة بعد.</div>`;
      list.innerHTML = '';
      return;
    }

    const top3 = ranked.slice(0, 3);
    const podiumStyles = [
      { medal: '🥇', label: 'المركز الأول', ring: 'border-amber-400 bg-gradient-to-b from-amber-500/25 to-[#06224a]', order: 'sm:order-2 sm:scale-105' },
      { medal: '🥈', label: 'المركز الثاني', ring: 'border-slate-300 bg-gradient-to-b from-slate-400/20 to-[#06224a]', order: 'sm:order-1' },
      { medal: '🥉', label: 'المركز الثالث', ring: 'border-orange-400 bg-gradient-to-b from-orange-500/20 to-[#06224a]', order: 'sm:order-3' }
    ];

    podium.innerHTML = top3.map((r, i) => {
      const st = podiumStyles[i];
      const p = r.participant;
      return `
        <div class="${st.order} p-5 rounded-3xl border-2 ${st.ring} shadow-2xl text-center space-y-2">
          <div class="text-5xl">${st.medal}</div>
          <div class="text-xs font-black text-amber-300 uppercase">${st.label}</div>
          <div class="text-xl sm:text-2xl font-black text-white">${esc(p.name)}</div>
          <div class="inline-block px-2.5 py-0.5 rounded-full bg-white/10 text-[11px] font-bold text-cyan-200">
            ${p.mode === 'group' ? '👥 مجموعة' : '👤 فردي'} • ${r.stats.completedCount}/5 ألعاب
          </div>
          ${p.mode === 'group' && p.members && p.members.length ? `<div class="text-[11px] text-slate-300">${p.members.map(esc).join(' • ')}</div>` : ''}
          <div class="pt-2 flex items-center justify-center gap-3">
            <span class="text-2xl sm:text-3xl font-black text-emerald-300">${r.stats.avgPct}%</span>
            <span class="text-sm font-bold text-slate-300">(${r.stats.totalScore} نقطة)</span>
          </div>
        </div>
      `;
    }).join('');

    const rest = ranked.slice(3);
    list.innerHTML = rest.map((r, i) => `
      <div class="p-3.5 rounded-2xl bg-white/10 border border-white/15 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <span class="w-9 h-9 rounded-xl bg-cyan-500/25 border border-cyan-400/50 flex items-center justify-center font-black text-sm">#${i + 4}</span>
          <div>
            <div class="font-black text-sm sm:text-base text-white">${esc(r.participant.name)}</div>
            <div class="text-[11px] text-cyan-200">${r.participant.mode === 'group' ? '👥 مجموعة' : '👤 فردي'} • ${r.stats.completedCount}/5 ألعاب</div>
          </div>
        </div>
        <div class="text-left">
          <div class="text-lg font-black text-emerald-300">${r.stats.avgPct}%</div>
          <div class="text-[11px] text-slate-300">${r.stats.totalScore} نقطة</div>
        </div>
      </div>
    `).join('');
  }

  async function importCode() {
    const inp = document.getElementById('unified-import-code-input');
    if (!inp || !inp.value.trim()) return;
    const dec = decodeResultCode(inp.value);
    if (!dec.ok) {
      notifyToast('⚠️ خطأ في الرمز', dec.error, 'red');
      return;
    }
    const d = dec.data;
    const p = {
      id: d.id || genId('imp'),
      mode: d.m === 'g' ? 'group' : 'individual',
      name: d.n,
      department: d.d || '',
      members: Array.isArray(d.mb) ? d.mb : [],
      registeredAt: d.ts || new Date().toISOString()
    };
    const entry = upsertLocalGameRecord(p, d.g, {
      score: d.sc,
      maxScore: d.ms,
      percentage: d.pc,
      durationSeconds: d.du,
      progressText: d.pt
    }, 'completed');
    await pushGameToServer(p, entry);
    inp.value = '';
    if (!state.serverOnline) state.db = loadLocalDb();
    refreshAllUI();
    notifyToast('✅ تم استيراد النتيجة', `أُضيفت نتيجة «${p.name}» بنجاح إلى لوحة النتائج.`, 'emerald');
  }

  async function deleteParticipant(pid) {
    if (!isSupervisorAuthed()) return;
    if (!window.confirm('هل تريد حذف سجل هذا المشترك/المجموعة من لوحة النتائج؟')) return;

    const db = loadLocalDb();
    db.participants = db.participants.filter(x => x.id !== pid);
    saveLocalDb(db);
    state.db.participants = state.db.participants.filter(x => x.id !== pid);

    if (state.serverOnline) {
      try {
        await fetch('/api/results/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ participantId: pid })
        });
      } catch (e) {}
    }
    refreshAllUI();
  }

  async function clearAllResults() {
    if (!isSupervisorAuthed()) return;
    if (!window.confirm('هل أنت متأكد من تصفير جميع النتائج والبدء من جديد؟')) return;

    const empty = { resultsShared: false, updatedAt: new Date().toISOString(), participants: [] };
    saveLocalDb(empty);
    state.db = empty;

    if (state.serverOnline) {
      try {
        await fetch('/api/results/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      } catch (e) {}
    }
    refreshAllUI();
    notifyToast('🗑️ تم تصفير اللوحة', 'أصبحت لوحة النتائج جاهزة لجولة تدريبية جديدة.', 'amber');
  }

  function exportCSV() {
    const ranked = getFilteredRankedParticipants(state.filterMode, state.filterGame);
    const headers = ['الترتيب', 'الاسم / المجموعة', 'النمط', 'الأعضاء', 'القسم', 'الألعاب المكتملة', 'النقاط', 'النسبة %', 'الزمن (ثانية)', 'لغز 1 %', 'لغز 2 %', 'لغز 3 %', 'لغز 4 %', 'لغز 5 %'];
    const rows = ranked.map((r, i) => {
      const p = r.participant;
      const gPct = gid => (p.games && p.games[gid] && p.games[gid].status === 'completed') ? p.games[gid].percentage : '';
      return [
        i + 1,
        p.name,
        p.mode === 'group' ? 'مجموعات' : 'فردي',
        (p.members || []).join(' | '),
        p.department || '',
        `${r.stats.completedCount}/5`,
        r.stats.totalScore,
        r.stats.avgPct,
        r.stats.totalDuration,
        gPct('puzzle'), gPct('icebreaker'), gPct('guardians'), gPct('safe-injection'), gPct('bundle-challenge')
      ];
    });
    const csv = '\uFEFF' + [headers, ...rows].map(line => line.map(v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `IPC_Results_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function refreshAllUI() {
    updateHeaderResultsButton();
    renderPortalBanner();
    updateEntrySupervisorUI();
    renderResultsBoard();
    const proj = document.getElementById('unified-projection-overlay');
    if (proj && !proj.classList.contains('hidden')) renderProjectionView();
  }

  // =========================================================================
  // INITIALIZATION & URL HANDLING
  // =========================================================================
  function tryLoadSnapshotFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const snapRaw = params.get('resultsSnapshot');
    if (!snapRaw) return false;
    try {
      const snap = decodeB64Json(snapRaw);
      if (snap && Array.isArray(snap.p)) {
        state.snapshotMode = true;
        state.db = {
          resultsShared: true,
          updatedAt: snap.ts || new Date().toISOString(),
          participants: snap.p.map(x => {
            const games = {};
            Object.keys(x.g || {}).forEach(gid => {
              const gv = x.g[gid];
              games[gid] = {
                gameId: gid,
                status: gv.s === 1 ? 'completed' : 'in_progress',
                score: gv.sc || 0,
                maxScore: gv.ms || 100,
                percentage: gv.pc || 0,
                durationSeconds: gv.d || 0
              };
            });
            return {
              id: x.i || genId('snap'),
              mode: x.m === 'g' ? 'group' : 'individual',
              name: x.n || 'مشترك',
              department: '',
              members: Array.isArray(x.mb) ? x.mb : [],
              games
            };
          })
        };
        return true;
      }
    } catch (e) {}
    return false;
  }

  async function init() {
    injectDOM();

    const params = new URLSearchParams(window.location.search);
    const isLegacySoloLink = !!(params.get('soloSession') && params.get('token')) || params.get('soloMode') === 'direct';

    // Restore active participant if already registered in this browser tab
    state.participant = loadActiveParticipant();
    if (state.participant) {
      syncParticipantIntoExistingGameVars(state.participant);
    }

    // Check snapshot URL (?resultsSnapshot=...)
    const hasSnapshot = tryLoadSnapshotFromUrl();
    if (hasSnapshot) {
      refreshAllUI();
      openResultsBoard();
      return;
    }

    state.db = loadLocalDb();
    await checkServerAvailability();
    await fetchStateFromServer();

    // Handle direct ?view=results link
    if (params.get('view') === 'results') {
      refreshAllUI();
      if (isSupervisorAuthed() || state.db.resultsShared) {
        openResultsBoard();
      } else {
        notifyToast('🔒 لوحة النتائج غير مشاركة', 'بانتظار قيام المشرف بتفعيل مشاركة النتائج.', 'amber');
      }
    } else if (!isLegacySoloLink && !state.participant && !isSupervisorAuthed()) {
      // FIRST VIEW: Choose Individual or Groups -> Enter Name(s) -> Play!
      openEntryGate();
    }

    // Background polling on LAN so live scores & Supervisor share-toggle update automatically
    if (state.serverOnline) {
      if (state.pollTimer) clearInterval(state.pollTimer);
      state.pollTimer = setInterval(() => {
        fetchStateFromServer();
      }, 3000);
    }

    // Listen to localStorage changes across tabs in standalone mode
    window.addEventListener('storage', (ev) => {
      if (ev.key === STORAGE_KEYS.LOCAL_DB && !state.serverOnline) {
        state.db = loadLocalDb();
        refreshAllUI();
      }
    });

    // Escape closes results/projection modals
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const proj = document.getElementById('unified-projection-overlay');
        if (proj && !proj.classList.contains('hidden')) { proj.classList.add('hidden'); return; }
        const qrM = document.getElementById('unified-share-qr-modal');
        if (qrM && !qrM.classList.contains('hidden')) { qrM.classList.add('hidden'); return; }
        const resM = document.getElementById('unified-results-modal');
        if (resM && !resM.classList.contains('hidden')) { closeResultsBoard(); }
      }
    });
  }

  // Expose Public API
  window.IPCUnified = {
    init,
    openEntryGate,
    closeEntryGate,
    selectMode,
    backToModeStep,
    addMemberInput,
    submitRegistration,
    handleEntrySupervisorClick,
    dismissEntryAsSupervisor,
    recordProgress,
    recordCompletion,
    openResultsBoard,
    closeResultsBoard,
    setModeFilter,
    setGameFilter,
    toggleShareWithStudents,
    openShareResultsModal,
    copyShareResultsUrl,
    whatsappShareResults,
    openProjectionView,
    importCode,
    deleteParticipant,
    clearAllResults,
    exportCSV,
    refreshNow: () => fetchStateFromServer(),
    copyLatestCode: (c) => copyStr(c),
    onAuthChanged: () => refreshAllUI(),
    getParticipant: () => state.participant
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { setTimeout(init, 120); });
  } else {
    setTimeout(init, 120);
  }
})();

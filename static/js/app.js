/**
 * Main Application Controller for Triathlon Performance & Health.
 * Manages dual-page navigation, weekly workout calendar, zone summary,
 * workout efficiency & decoupling modal, PMC chart, and AI Coach chatbot.
 */

const state = {
  currentTab: 'calendar', // 'calendar' | 'form' | 'tests'
  weekOffset: 0,
  weekData: null,
  weekCache: {},
  pmcDays: 90,
  pmcData: null,
  healthDays: 90,
  healthLoadData: null,
  volumeHistoryData: null,
  selectedSeason: 'Temporada 2027 (Actual)',
  testsData: null,
  competitionsData: null,
  activeZoneSport: 'all',
  chatHistory: [],
  athleteStatus: null,
  isSyncing: false,
  activityDetailCache: {},
  prefetchingActivities: new Set(),
};

// ==========================================
// Instant Stale-While-Revalidate (SWR) Client Cache (localStorage)
// ==========================================
const TC_STORAGE_PREFIX = 'tricoach_swr_v1_';
const TC_ACT_INDEX_KEY = `${TC_STORAGE_PREFIX}act_lru`;
const TC_MAX_CACHED_ACTS = 14;

function tcCacheGet(key, maxAgeMs = 86400000) {
  try {
    const raw = localStorage.getItem(TC_STORAGE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (maxAgeMs && parsed.ts && (Date.now() - parsed.ts) > maxAgeMs) return null;
    return parsed.data;
  } catch (e) {
    return null;
  }
}

function tcCacheSet(key, data) {
  try {
    localStorage.setItem(TC_STORAGE_PREFIX + key, JSON.stringify({ ts: Date.now(), data }));
  } catch (e) {
    // Ignore storage quota errors cleanly
  }
}

function tcCacheGetActivity(activityId) {
  return tcCacheGet(`act_${activityId}`, 7 * 86400000);
}

function tcCacheSaveActivity(activityId, data) {
  if (!data || data._isLoading) return;
  try {
    const aid = String(activityId);
    tcCacheSet(`act_${aid}`, data);
    let idx = [];
    try {
      idx = JSON.parse(localStorage.getItem(TC_ACT_INDEX_KEY) || '[]');
      if (!Array.isArray(idx)) idx = [];
    } catch (_) { idx = []; }
    idx = [aid, ...idx.filter(x => x !== aid)];
    while (idx.length > TC_MAX_CACHED_ACTS) {
      const evicted = idx.pop();
      try { localStorage.removeItem(`${TC_STORAGE_PREFIX}act_${evicted}`); } catch (_) {}
    }
    localStorage.setItem(TC_ACT_INDEX_KEY, JSON.stringify(idx));
  } catch (e) {
    // Ignore quota limits
  }
}

// Initialize on DOM load
document.addEventListener('DOMContentLoaded', () => {
  initPWA();
  initApp();
  setupEventListeners();
});

function initPWA() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/static/sw.js').catch(() => {});
  }
}

async function initApp() {
  loadStatus();
  loadWeek(0);
}

function setupEventListeners() {
  // Navigation Tabs
  document.querySelectorAll('[data-tab-target]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const target = btn.getAttribute('data-tab-target');
      switchTab(target);
    });
  });

  // Week Controls
  document.getElementById('btn-prev-week')?.addEventListener('click', () => loadWeek(state.weekOffset - 1));
  document.getElementById('btn-next-week')?.addEventListener('click', () => loadWeek(state.weekOffset + 1));
  document.getElementById('btn-current-week')?.addEventListener('click', () => loadWeek(0));

  // Sync Buttons (Desktop pill bar + Mobile bottom bar)
  document.querySelectorAll('[data-action="sync"]').forEach(btn => {
    btn.addEventListener('click', () => syncAllData());
  });

  // Settings Modal Buttons (Desktop pill bar + Mobile bottom bar)
  document.querySelectorAll('[data-action="settings"]').forEach(btn => {
    btn.addEventListener('click', () => openSettingsModal());
  });
  document.getElementById('btn-close-settings')?.addEventListener('click', () => closeSettingsModal());
  document.getElementById('btn-save-settings')?.addEventListener('click', () => saveSettings());
  document.getElementById('btn-test-garmin')?.addEventListener('click', () => testGarmin());
  document.getElementById('btn-test-intervals')?.addEventListener('click', () => testIntervals());
  document.getElementById('btn-sync-thresholds')?.addEventListener('click', () => syncThresholds());

  // Activity & Planned Modal Close
  document.getElementById('btn-close-activity-modal')?.addEventListener('click', () => closeActivityModal());
  document.getElementById('btn-close-planned-modal')?.addEventListener('click', () => closePlannedModal());

  // PMC Range Pills (Clean Light Capsule Style)
  document.querySelectorAll('[data-pmc-days]').forEach(pill => {
    pill.addEventListener('click', () => {
      const days = parseInt(pill.getAttribute('data-pmc-days'), 10);
      document.querySelectorAll('[data-pmc-days]').forEach(p => {
        p.classList.remove('bg-white', 'text-slate-900', 'font-semibold', 'shadow-sm', 'shadow-xs', 'border', 'border-slate-200/70', 'bg-[#0284c7]', 'text-white');
        p.classList.add('text-slate-600', 'hover:text-slate-900');
      });
      pill.classList.remove('text-slate-600', 'hover:text-slate-900');
      pill.classList.add('bg-white', 'text-slate-900', 'font-semibold', 'shadow-sm', 'border', 'border-slate-200/70');
      loadPMC(days);
    });
  });

  // Combined Health & Load Range Pills (30d, 60d, 90d, 180d, 1 año)
  document.querySelectorAll('[data-health-days]').forEach(pill => {
    pill.addEventListener('click', () => {
      const days = parseInt(pill.getAttribute('data-health-days'), 10);
      document.querySelectorAll('[data-health-days]').forEach(p => {
        p.classList.remove('bg-white', 'text-slate-900', 'font-semibold', 'shadow-sm', 'shadow-xs', 'border', 'border-slate-200/70', 'bg-[#0284c7]', 'text-white');
        p.classList.add('text-slate-600', 'hover:text-slate-900');
      });
      pill.classList.remove('text-slate-600', 'hover:text-slate-900');
      pill.classList.add('bg-white', 'text-slate-900', 'font-semibold', 'shadow-sm', 'border', 'border-slate-200/70');
      loadHealthLoadHistory(days);
    });
  });

  // Chatbot
  document.getElementById('form-chat')?.addEventListener('submit', (e) => {
    e.preventDefault();
    submitChatMessage();
  });

  // Quick Prompt Pills
  document.querySelectorAll('[data-quick-prompt]').forEach(chip => {
    chip.addEventListener('click', () => {
      const input = document.getElementById('chat-input');
      if (input) {
        input.value = chip.getAttribute('data-quick-prompt');
        submitChatMessage();
      }
    });
  });
}

function switchTab(tabId) {
  if (window.closeProgressionTooltip) {
    window.closeProgressionTooltip();
  }
  state.currentTab = tabId;
  const page1 = document.getElementById('page-calendar');
  const page2 = document.getElementById('page-form');
  const page3 = document.getElementById('page-tests');

  // Desktop & mobile tab buttons
  document.querySelectorAll('[data-tab-target]').forEach(btn => {
    const isTarget = btn.getAttribute('data-tab-target') === tabId;
    const isMobile = btn.closest('nav.md\\:hidden') || btn.classList.contains('flex-col');
    if (isMobile) {
      if (isTarget) {
        btn.classList.add('text-[#0284c7]');
        btn.classList.remove('text-slate-500', 'text-slate-400');
      } else {
        btn.classList.remove('text-[#0284c7]');
        btn.classList.add('text-slate-500');
      }
    } else {
      if (isTarget) {
        btn.classList.add('bg-slate-900', 'text-white', 'shadow-sm');
        btn.classList.remove('text-slate-600', 'hover:text-slate-900', 'text-slate-300', 'hover:text-white', 'text-slate-400', 'bg-[#0284c7]', 'shadow-xs');
      } else {
        btn.classList.remove('bg-slate-900', 'text-white', 'shadow-sm', 'shadow-xs', 'bg-[#0284c7]', 'text-slate-300', 'hover:text-white');
        btn.classList.add('text-slate-600', 'hover:text-slate-900');
      }
    }
  });

  if (tabId === 'calendar') {
    page1?.classList.remove('hidden');
    page2?.classList.add('hidden');
    page3?.classList.add('hidden');
  } else if (tabId === 'form') {
    page1?.classList.add('hidden');
    page2?.classList.remove('hidden');
    page3?.classList.add('hidden');
    // Load PMC if not loaded yet
    if (!state.pmcData) {
      loadPMC(state.pmcDays);
    }
    // Load Combined Health & Load Chart + Semaphore
    if (!state.healthLoadData) {
      loadHealthLoadHistory(state.healthDays);
    }
    // Load weekly volume history
    if (!state.volumeHistoryData) {
      loadWeeklyVolume();
    }
  } else if (tabId === 'tests') {
    page1?.classList.add('hidden');
    page2?.classList.add('hidden');
    page3?.classList.remove('hidden');
    loadTestsPage();
  }
}

function applyStatusData(data) {
  if (!data) return;
  state.athleteStatus = data;

  // Update athlete greeting
  const nameEl = document.getElementById('athlete-name-display');
  if (nameEl) nameEl.textContent = data.athlete_name || 'Pastor';

  const phaseEl = document.getElementById('athlete-phase-display');
  if (phaseEl) phaseEl.textContent = data.athlete_phase || 'Periodo de Base Aeróbica';

  // Status Badges
  const garminBadge = document.getElementById('garmin-status-pill');
  if (garminBadge && data.garmin) {
    if (data.garmin.connected) {
      garminBadge.className = 'flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20';
      garminBadge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span> Garmin Conectado`;
    } else {
      garminBadge.className = 'flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-amber-500/10 text-amber-400 border border-amber-500/20 cursor-pointer';
      garminBadge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span> Conectar Garmin`;
      garminBadge.onclick = openSettingsModal;
    }
  }

  const intervalsBadge = document.getElementById('intervals-status-pill');
  if (intervalsBadge && data.intervals) {
    if (data.intervals.connected) {
      intervalsBadge.className = 'flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-orange-500/10 text-orange-400 border border-orange-500/20';
      intervalsBadge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-orange-400 animate-pulse"></span> Intervals.icu Conectado`;
    } else {
      intervalsBadge.className = 'flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-slate-800 text-slate-400 border border-slate-700 cursor-pointer';
      intervalsBadge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-slate-500"></span> Intervals.icu`;
      intervalsBadge.onclick = openSettingsModal;
    }
  }

  // Mobile Remote URL & QR Code
  const publicUrl = data.public_url || 'http://192.168.1.135:8000';
  const mobileLinkEl = document.getElementById('mobile-public-url');
  if (mobileLinkEl) {
    mobileLinkEl.textContent = publicUrl;
    mobileLinkEl.href = publicUrl;
  }
  const qrImg = document.getElementById('mobile-qr-img');
  if (qrImg) {
    qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(publicUrl)}`;
  }
  const btnCopy = document.getElementById('btn-copy-public-url');
  if (btnCopy) {
    btnCopy.onclick = () => {
      navigator.clipboard.writeText(publicUrl).then(() => {
        btnCopy.textContent = '¡Copiado!';
        setTimeout(() => { btnCopy.textContent = 'Copiar'; }, 2000);
      }).catch(() => {
        prompt('Copia este enlace para abrir en tu móvil:', publicUrl);
      });
    };
  }
}

async function loadStatus() {
  // 0ms instant hydration from localStorage
  const cachedStatus = tcCacheGet('status', 7 * 86400000);
  if (cachedStatus) {
    applyStatusData(cachedStatus);
  }
  try {
    const res = await fetch('/api/status');
    const data = await res.json();
    tcCacheSet('status', data);
    applyStatusData(data);
  } catch (err) {
    console.error('Error loading status:', err);
  }
}

function applyWeekData(offset, data) {
  if (!data) return;
  state.weekData = data;
  if (!state.weekCache) state.weekCache = {};
  state.weekCache[offset] = data;

  if (data.thresholds) {
    if (!state.athleteStatus) state.athleteStatus = {};
    state.athleteStatus.thresholds = {
      ...(state.athleteStatus.thresholds || {}),
      ...data.thresholds
    };
  }

  const titleEl = document.getElementById('week-title-display');
  if (titleEl) {
    const isCurrent = offset === 0 ? ' (Esta semana)' : '';
    titleEl.textContent = `${data.week_label}${isCurrent}`;
  }

  const dateRangeEl = document.getElementById('week-dates-display');
  if (dateRangeEl) {
    dateRangeEl.textContent = data.date_range;
  }

  renderCalendarGrid(data.days || []);
  renderWeeklyZoneSummary(data.zone_summary, data.totals);
}

function prefetchActivityFast(activityId) {
  const aid = String(activityId || '');
  if (!aid) return;
  if (state.activityDetailCache[aid] && !state.activityDetailCache[aid]._isLoading) return;
  const lsCached = tcCacheGetActivity(aid);
  if (lsCached && !lsCached.ai_pending) {
    state.activityDetailCache[aid] = lsCached;
    return;
  }
  if (!state.prefetchingActivities) state.prefetchingActivities = new Set();
  if (state.prefetchingActivities.has(aid)) return;
  state.prefetchingActivities.add(aid);

  fetch(`/api/activity/${aid}?fast=true`)
    .then(r => (r.ok ? r.json() : null))
    .then(data => {
      if (data && data.activity) {
        state.activityDetailCache[aid] = data;
        if (!data.ai_pending) tcCacheSaveActivity(aid, data);
      }
    })
    .catch(() => {})
    .finally(() => {
      state.prefetchingActivities.delete(aid);
    });
}
window.prefetchActivityFast = prefetchActivityFast;

function scheduleIdlePrefetchForWeek(weekData) {
  if (!weekData || !Array.isArray(weekData.days)) return;
  const recentIds = [];
  for (let dIdx = weekData.days.length - 1; dIdx >= 0; dIdx--) {
    const comp = weekData.days[dIdx].completed || [];
    for (let aIdx = comp.length - 1; aIdx >= 0; aIdx--) {
      const aid = String(comp[aIdx].activity_id || '');
      if (aid && !recentIds.includes(aid)) recentIds.push(aid);
      if (recentIds.length >= 2) break;
    }
    if (recentIds.length >= 2) break;
  }
  setTimeout(() => {
    recentIds.forEach(id => prefetchActivityFast(id));
    if (!Array.isArray(state.gearCatalog) || state.gearCatalog.length === 0) {
      fetchGearCatalog(false).catch(() => {});
    }
  }, 450);
}

function setSyncSpinning(spinning) {
  document.querySelectorAll('[data-action="sync"] svg').forEach(svg => {
    if (spinning) svg.classList.add('animate-spin');
    else svg.classList.remove('animate-spin');
  });
}

async function loadWeek(offset, forceRefresh = false) {
  state.weekOffset = offset;
  const container = document.getElementById('week-days-container');

  // 0ms SWR Instant Render: hydrate from in-memory or localStorage before network returns!
  let showedCached = false;
  if (!forceRefresh) {
    const memWeek = state.weekCache && state.weekCache[offset];
    const lsWeek = memWeek || tcCacheGet(`week_${offset}`, 24 * 3600000);
    if (lsWeek && Array.isArray(lsWeek.days)) {
      applyWeekData(offset, lsWeek);
      showedCached = true;
    }
  }

  let wakeHintTimer = null;
  if (!showedCached && container) {
    container.innerHTML = `
      <div class="col-span-full py-16 flex flex-col items-center justify-center text-slate-400">
        <svg class="animate-spin h-8 w-8 text-[#0284c7] mb-3" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg>
        <span class="text-sm" id="week-loading-text">Cargando semana y actividades...</span>
        <span class="text-xs text-slate-400 mt-1 hidden" id="week-loading-hint">El servidor se está iniciando en Render, espera unos segundos...</span>
      </div>`;
    wakeHintTimer = setTimeout(() => {
      document.getElementById('week-loading-hint')?.classList.remove('hidden');
    }, 3500);
  } else {
    setSyncSpinning(true);
  }

  try {
    const url = `/api/week?offset=${offset}` + (forceRefresh ? '&refresh=true' : '');
    let res = await fetch(url);
    // Single graceful retry if Render Free container returns transient 502/503 while booting
    if (!res.ok && (res.status === 502 || res.status === 503 || res.status === 504)) {
      await new Promise(r => setTimeout(r, 2500));
      res = await fetch(url);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // Ignore stale responses if user already switched to another week
    if (state.weekOffset !== offset) return;
    tcCacheSet(`week_${offset}`, data);
    applyWeekData(offset, data);
    if (offset === 0) {
      scheduleIdlePrefetchForWeek(data);
    }
  } catch (err) {
    console.error('Error loading week:', err);
    if (!showedCached && container) {
      container.innerHTML = `<div class="col-span-full py-8 text-center text-rose-500 text-sm">Error al cargar la semana. <button type="button" onclick="loadWeek(${offset}, true)" class="ml-1 underline font-semibold text-[#0284c7]">Reintentar</button></div>`;
    }
  } finally {
    if (wakeHintTimer) clearTimeout(wakeHintTimer);
    if (showedCached) {
      setSyncSpinning(false);
    }
  }
}

function renderCalendarGrid(days) {
  const container = document.getElementById('week-days-container');
  if (!container) return;

  container.innerHTML = '';

  days.forEach(day => {
    const isToday = day.is_today;
    const dayCard = document.createElement('div');
    dayCard.className = `flex flex-col rounded-xl overflow-hidden bg-white border transition-all ${
      isToday ? 'border-[#0284c7] shadow-md shadow-[#0284c7]/10 ring-2 ring-[#0284c7]/25' : 'border-slate-200 shadow-xs'
    }`;

    // Day Header
    const formattedDate = day.date.substring(5).replace('-', '/');
    const w = day.wellness || {};
    const rhrBadge = w.resting_hr ? `<span title="FC Reposo">${w.resting_hr} bpm</span>` : '';
    let hrvText = '';
    if (w.hrv_ms) {
      hrvText = `${w.hrv_ms} ms`;
    } else if (w.hrv_status) {
      hrvText = w.hrv_status === 'BALANCED' ? 'Equilibrada' : w.hrv_status;
    }
    const hrvBadge = hrvText ? `<span title="VFC">${hrvText}</span>` : '';

    dayCard.innerHTML = `
      <div class="px-3 py-2 bg-slate-50 border-b border-slate-200">
        <div class="flex items-center justify-between gap-1 mb-1">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="text-xs uppercase tracking-wider font-bold ${isToday ? 'text-[#0284c7]' : 'text-slate-700'} truncate">${day.day_name}</span>
            <span class="text-xs font-mono text-slate-500 shrink-0">${formattedDate}</span>
          </div>
          <button type="button" onclick="openAddNoteModal('${day.date}', '${day.day_name}')"
                  title="Añadir nota en Intervals.icu para el ${day.day_name}"
                  class="px-1.5 py-0.5 rounded bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 text-[10px] font-medium flex items-center gap-0.5 transition-colors shrink-0">
            <span>+</span><span>Nota</span>
          </button>
        </div>
        <div class="flex items-center gap-1.5 text-[10px] font-mono text-slate-500">
          ${rhrBadge}
          ${(rhrBadge && hrvBadge) ? `<span class="text-slate-400">•</span>` : ''}
          ${hrvBadge}
        </div>
      </div>
      <div class="p-2.5 flex-1 flex flex-col gap-2.5 bg-white">
        <!-- Planned Section -->
        <div>
          <div class="text-[10px] uppercase font-bold text-slate-400 mb-1 flex items-center justify-between">
            <span>Planificado</span>
            <span class="text-slate-400 font-mono">${day.planned.length}</span>
          </div>
          <div class="flex flex-col gap-1.5" id="planned-${day.date}">
            ${renderPlannedItems(day.planned)}
          </div>
        </div>

        <!-- Completed Section -->
        <div class="pt-2 border-t border-slate-200 flex-1">
          <div class="text-[10px] uppercase font-bold text-emerald-600 mb-1 flex items-center justify-between">
            <span class="flex items-center gap-1 font-semibold">
              <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg>
              Realizado
            </span>
            <span class="text-slate-400 font-mono">${day.completed.length}</span>
          </div>
          <div class="flex flex-col gap-1.5" id="completed-${day.date}">
            ${renderCompletedItems(day.completed)}
          </div>
        </div>
      </div>
    `;

    container.appendChild(dayCard);
  });
}

function renderPlannedItems(items) {
  if (!items || items.length === 0) {
    return `<div class="text-xs text-slate-400 italic py-1.5 text-center">Descanso o libre</div>`;
  }

  return items.map(it => {
    // NOTE items (entrenador or athlete notes)
    if (it.is_note) {
      const descPreview = (it.description || '').substring(0, 80);
      return `
        <div class="p-2 rounded-lg bg-amber-50/70 hover:bg-amber-100/70 border border-amber-200 border-l-[3.5px] border-l-amber-500 text-xs transition-all group shadow-xs flex items-start justify-between gap-1.5">
          <div onclick="openPlannedModal('${it.id}')" class="flex-1 cursor-pointer min-w-0">
            <div class="flex items-center justify-between gap-1 mb-0.5">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-amber-600 text-[10px]">📝</span>
                <span class="font-semibold text-amber-900 text-[11px] truncate">${it.name}</span>
              </div>
              <span class="text-[9px] text-amber-700/80 group-hover:text-amber-800 transition-colors shrink-0">Ver ↗</span>
            </div>
            ${descPreview ? `<div class="text-[10px] text-slate-600 leading-snug line-clamp-2">${descPreview}</div>` : ''}
          </div>
          <button type="button" onclick="event.stopPropagation(); deleteNoteEvent('${it.id}')"
                  title="Eliminar nota de Intervals.icu"
                  class="text-slate-400 hover:text-rose-600 p-0.5 rounded opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>
          </button>
        </div>
      `;
    }

    const sportBadge = getSportBadge(it.sport_type, 'sm');
    const borderLeftClass = getSportBorderLeftClass(it.sport_type);
    const durMins = Math.round((it.planned_duration_seconds || 0) / 60);
    const distKm = it.planned_distance_meters > 0 
      ? (it.planned_distance_meters / (it.sport_type === 'swimming' ? 1 : 1000)).toFixed(it.sport_type === 'swimming' ? 0 : 1) + (it.sport_type === 'swimming' ? 'm' : 'km') 
      : '';

    return `
      <div onclick="openPlannedModal('${it.id}')"
           class="p-2 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 ${borderLeftClass} text-xs cursor-pointer transition-all group shadow-xs">
        <div class="flex items-center justify-between gap-1.5 mb-1.5">
          <div class="flex items-center gap-1.5 min-w-0">
            ${sportBadge}
            <div class="font-semibold text-slate-900 group-hover:text-[#0284c7] transition-colors truncate text-xs">${it.name}</div>
          </div>
          <span class="text-[9px] text-slate-400 group-hover:text-[#0284c7] opacity-60 group-hover:opacity-100 transition-opacity shrink-0">↗</span>
        </div>
        <div class="flex items-center justify-between text-[11px] text-slate-500 font-mono">
          <span>${durMins ? durMins + ' min' : ''}${distKm ? ` • ${distKm}` : ''}</span>
          ${it.planned_load ? `<span class="text-[#d97706] font-bold">${it.planned_load} TSS</span>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

function renderCompletedItems(items) {
  if (!items || items.length === 0) {
    return `<div class="text-xs text-slate-400 italic py-1.5 text-center">Sin actividades registradas</div>`;
  }

  return items.map(act => {
    const sportBadge = getSportBadge(act.sport_type, 'sm');
    const borderLeftClass = getSportBorderLeftClass(act.sport_type);
    const durMins = Math.round((act.duration_seconds || 0) / 60);
    const dist = act.distance_meters > 0 
      ? (act.distance_meters / (act.sport_type === 'swimming' ? 1 : 1000)).toFixed(act.sport_type === 'swimming' ? 0 : 1) + (act.sport_type === 'swimming' ? 'm' : 'km')
      : '';
    const tssVal = (act.tss !== undefined && act.tss !== null)
      ? Math.round(act.tss)
      : (act.training_load !== undefined && act.training_load !== null ? Math.round(act.training_load) : null);
    const hr = act.avg_heart_rate ? `${Math.round(act.avg_heart_rate)} bpm` : '';

    // Efficiency badge
    let effBadge = '';
    const eff = act.efficiency || {};
    if (act.sport_type === 'cycling' && eff.fec) {
      effBadge = `<span class="text-[#d97706] font-mono font-medium">FEc: ${eff.fec}</span>`;
    } else if (act.sport_type === 'running' && eff.fecp) {
      effBadge = `<span class="text-[#059669] font-mono font-medium">FEcp: ${eff.fecp}</span>`;
    } else if (act.sport_type === 'swimming' && eff.pace_str) {
      effBadge = `<span class="text-[#00a8cc] font-mono font-medium">${eff.pace_str}</span>`;
    }

    return `
      <div onclick="openActivityModal('${act.activity_id}')" onmouseenter="prefetchActivityFast('${act.activity_id}')" 
           class="p-2.5 rounded-lg bg-white hover:bg-slate-50 border border-slate-200 ${borderLeftClass} cursor-pointer shadow-xs transition-all group">
        <div class="flex items-center justify-between gap-1.5 mb-1.5">
          <div class="flex items-center gap-1.5 min-w-0">
            ${sportBadge}
            <div class="font-bold text-slate-900 group-hover:text-[#0284c7] text-xs truncate transition-colors">
              ${act.name}
            </div>
          </div>
          <span class="w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-emerald-100 shrink-0" title="Completado"></span>
        </div>
        <div class="flex items-center justify-between flex-wrap gap-x-1.5 gap-y-0.5 text-[11px] text-slate-600 font-mono mb-1.5">
          <span>${durMins} min${dist ? ` • ${dist}` : ''}${tssVal !== null ? ` • <span class="text-[#d97706] font-bold">${tssVal} TSS</span>` : ''}</span>
          ${hr ? `<span class="text-rose-600 font-medium">${hr}</span>` : ''}
        </div>
        <div class="flex items-center justify-between text-[10px] pt-1.5 border-t border-slate-100 gap-1">
          <div class="truncate min-w-0 font-mono text-[10px]">${effBadge || '<span class="text-slate-400">OK</span>'}</div>
          <span class="text-[#0284c7] hover:text-[#0369a1] flex items-center gap-0.5 group-hover:underline font-semibold shrink-0">
            Análisis
            <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path></svg>
          </span>
        </div>
      </div>
    `;
  }).join('');
}

function renderWeeklyZoneSummary(zoneSummary, totals) {
  const container = document.getElementById('weekly-zones-container');
  if (!container) return;

  const sports = [
    { key: 'swimming', label: 'Natación', color: 'from-[#00a8cc] to-blue-600' },
    { key: 'cycling', label: 'Ciclismo', color: 'from-[#f59e0b] to-orange-600' },
    { key: 'running', label: 'Carrera a Pie', color: 'from-[#10b981] to-emerald-600' },
    { key: 'strength', label: 'Fuerza & Core', color: 'from-[#8b5cf6] to-indigo-600' }
  ];

  let html = `
    <!-- Totals Header -->
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
      <div class="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-xs">
        <span class="text-xs text-slate-500 mb-1">Tiempo Planificado</span>
        <span class="text-lg font-bold font-mono text-slate-900">${totals.planned_hours} h</span>
      </div>
      <div class="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-xs">
        <span class="text-xs text-slate-500 mb-1">Tiempo Realizado</span>
        <span class="text-lg font-bold font-mono text-emerald-600">${totals.completed_hours} h</span>
      </div>
      <div class="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-xs">
        <span class="text-xs text-slate-500 mb-1">Carga Planificada</span>
        <span class="text-lg font-bold font-mono text-amber-600">${totals.planned_load} TSS</span>
      </div>
      <div class="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-xs">
        <span class="text-xs text-slate-500 mb-1">Carga Realizada</span>
        <span class="text-lg font-bold font-mono text-[#0284c7]">${totals.completed_load} TSS</span>
      </div>
    </div>

    <!-- Summary Table: Totales Semanales por Disciplina (Tiempo & Km) -->
    <div class="mb-6 overflow-hidden rounded-xl border border-slate-200 bg-white p-3 sm:p-4 shadow-xs">
      <div class="flex items-center justify-between mb-3 pb-2 border-b border-slate-200">
        <div class="flex items-center gap-2">
          <span class="text-base text-amber-500">📊</span>
          <h4 class="text-xs font-bold text-slate-900 uppercase tracking-wider">Totales de la Semana por Disciplina</h4>
        </div>
        <span class="text-[11px] font-mono text-slate-500">Tiempo & Kilómetros (Plan vs Real)</span>
      </div>

      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead>
            <tr class="text-[10px] uppercase font-mono text-slate-500 border-b border-slate-200 bg-slate-50">
              <th class="py-2 px-2 font-semibold">Disciplina</th>
              <th class="py-2 px-2 font-semibold text-right">Tiempo Plan</th>
              <th class="py-2 px-2 font-semibold text-right">Tiempo Real</th>
              <th class="py-2 px-2 font-semibold text-right">Distancia Plan</th>
              <th class="py-2 px-2 font-semibold text-right">Distancia Real</th>
              <th class="py-2 px-2 font-semibold text-right">Carga (TSS)</th>
              <th class="py-2 px-2 font-semibold text-right">Cumplimiento</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 font-mono text-[11px]">
            ${renderDisciplineTotalRows(zoneSummary, totals)}
          </tbody>
        </table>
      </div>
    </div>

    <!-- Sports Discipline Zone Rows -->
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
  `;

  sports.forEach(sp => {
    const data = zoneSummary[sp.key] || { planned_hours: 0, completed_hours: 0, compliance_percent: 0, zones: {} };
    const pct = data.compliance_percent;
    const progressWidth = Math.min(pct, 100);
    const pDist = data.planned_distance_formatted || (sp.key === 'strength' ? '-' : '0 km');
    const cDist = data.completed_distance_formatted || (sp.key === 'strength' ? '-' : '0 km');

    html += `
      <div class="p-4 rounded-xl bg-white border border-slate-200 shadow-xs flex flex-col justify-between">
        <div>
          <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
            <div class="flex items-center gap-2.5">
              ${getSportBadge(sp.key, 'md')}
              <div>
                <span class="font-bold text-slate-900 text-sm block">${sp.label}</span>
                <span class="text-[10px] text-slate-500 font-mono">
                  ${data.planned_sessions || 0} planif. • ${data.completed_sessions || 0} hechas
                </span>
              </div>
            </div>

            <!-- TIEMPO Y KM (PLAN VS REAL) -->
            <div class="flex flex-wrap items-center gap-1.5 text-xs font-mono">
              <div class="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px]" title="Tiempo Planificado vs Real">
                <span class="text-slate-600">⏱️ ${data.planned_hours}h</span>
                <span class="text-slate-400">/</span>
                <span class="text-emerald-600 font-bold">${data.completed_hours}h</span>
              </div>

              ${sp.key !== 'strength' ? `
                <div class="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px]" title="Distancia Planificada vs Real">
                  <span class="text-slate-600">📍 ${pDist}</span>
                  <span class="text-slate-400">/</span>
                  <span class="text-[#0284c7] font-bold">${cDist}</span>
                </div>
              ` : ''}

              <span class="text-xs px-2 py-0.5 rounded-full font-bold ${pct >= 90 ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-amber-50 text-amber-700 border border-amber-200'}">
                ${pct}%
              </span>
            </div>
          </div>

          <!-- Overall Discipline Progress Bar -->
          <div class="w-full bg-slate-100 rounded-full h-2 mb-4 overflow-hidden">
            <div class="h-2 rounded-full bg-gradient-to-r ${sp.color}" style="width: ${progressWidth}%"></div>
          </div>

          <!-- Zone Breakdown Table -->
          <div class="space-y-1.5">
            <div class="grid grid-cols-6 text-[10px] font-semibold uppercase text-slate-400 px-1">
              <span class="col-span-2">${sp.key === 'swimming' ? 'Zona (Ritmo • m)' : (sp.key === 'cycling' ? 'Zona (Potencia • min)' : (sp.key === 'running' ? 'Zona (Ritmo • min)' : 'Zona'))}</span>
              <span class="text-right">${sp.key === 'swimming' ? 'Plan (m)' : 'Plan'}</span>
              <span class="text-right">${sp.key === 'swimming' ? 'Real (m)' : 'Real'}</span>
              <span class="col-span-2 text-right">Comparativa</span>
            </div>
            ${renderZoneRows(data.zones, sp.key, data.zone_unit, data.zone_ranges)}
          </div>
        </div>
      </div>
    `;
  });

  html += `</div>`;
  container.innerHTML = html;
}

function renderZoneRows(zones, sportKey = '', zoneUnit = 'minutes', zoneRanges = null) {
  const isSwimMeters = sportKey === 'swimming' || zoneUnit === 'meters';
  const hasSevenZones = sportKey === 'swimming' || sportKey === 'cycling' || sportKey === 'running' || (zones && ('Z6' in zones || 'Z7' in zones));
  const zoneKeys = hasSevenZones ? ['Z1', 'Z2', 'Z3', 'Z4', 'Z5', 'Z6', 'Z7'] : ['Z1', 'Z2', 'Z3', 'Z4', 'Z5'];
  const zoneHex = {
    'Z1': '#009e80',
    'Z2': '#009e00',
    'Z3': '#ffcb0e',
    'Z4': '#ff7f0e',
    'Z5': '#dd0447',
    'Z6': '#6633cc',
    'Z7': '#504861'
  };

  if (isSwimMeters) {
    let maxMeters = 500;
    zoneKeys.forEach(zKey => {
      const zd = (zones && zones[zKey]) || {};
      const pm = zd.planned_meters || 0;
      const cm = zd.completed_meters || 0;
      if (pm > maxMeters) maxMeters = pm;
      if (cm > maxMeters) maxMeters = cm;
    });

    let rows = '';
    for (const zKey of zoneKeys) {
      const zData = (zones && zones[zKey]) || { planned_meters: 0, completed_meters: 0 };
      const pMeters = Math.round(zData.planned_meters || 0);
      const cMeters = Math.round(zData.completed_meters || 0);
      const pWidth = Math.min((pMeters / maxMeters) * 100, 100);
      const cWidth = Math.min((cMeters / maxMeters) * 100, 100);
      const hex = zoneHex[zKey] || '#009e00';
      const rLbl = (zoneRanges && zoneRanges[zKey]) ? zoneRanges[zKey] : '';

      rows += `
        <div class="grid grid-cols-6 items-center text-xs py-1.5 px-1.5 rounded-lg hover:bg-slate-50/80 transition-colors font-mono" title="${zKey}${rLbl ? ` (${rLbl} /100m)` : ''}">
          <div class="col-span-2 flex items-center gap-1.5 text-slate-700 min-w-0">
            <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${hex};"></span>
            <span class="font-semibold shrink-0">${zKey}</span>
            ${rLbl ? `<span class="text-[10px] text-slate-400 truncate">${rLbl}</span>` : ''}
          </div>
          <div class="text-right text-slate-500 whitespace-nowrap">${pMeters} m</div>
          <div class="text-right whitespace-nowrap ${cMeters >= pMeters && pMeters > 0 ? 'text-emerald-600 font-bold' : 'text-slate-800'}">${cMeters} m</div>
          <div class="col-span-2 pl-3 flex flex-col gap-1">
            <!-- Planned Bar (soft neutral pill) -->
            <div class="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
              <div class="bg-slate-300/90 h-1.5 rounded-full transition-all" style="width: ${pWidth}%"></div>
            </div>
            <!-- Completed Bar (borderless rounded zone pill) -->
            <div class="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
              <div class="h-1.5 rounded-full transition-all" style="width: ${cWidth}%; background-color: ${hex};"></div>
            </div>
          </div>
        </div>
      `;
    }
    return rows;
  }

  let maxMin = 30;
  zoneKeys.forEach(zKey => {
    const zd = (zones && zones[zKey]) || {};
    const pm = zd.planned_mins || 0;
    const cm = zd.completed_mins || 0;
    if (pm > maxMin) maxMin = pm;
    if (cm > maxMin) maxMin = cm;
  });

  let rows = '';
  for (const zKey of zoneKeys) {
    const zData = (zones && zones[zKey]) || { planned_mins: 0, completed_mins: 0 };
    const pMin = zData.planned_mins || 0;
    const cMin = zData.completed_mins || 0;
    const pWidth = Math.min((pMin / maxMin) * 100, 100);
    const cWidth = Math.min((cMin / maxMin) * 100, 100);
    const hex = zoneHex[zKey] || '#009e00';
    const rLbl = (zoneRanges && zoneRanges[zKey]) ? zoneRanges[zKey] : '';
    const unitHint = sportKey === 'cycling' ? '' : (sportKey === 'running' ? ' /km' : '');

    rows += `
      <div class="grid grid-cols-6 items-center text-xs py-1.5 px-1.5 rounded-lg hover:bg-slate-50/80 transition-colors font-mono" title="${zKey}${rLbl ? ` (${rLbl}${unitHint})` : ''}">
        <div class="col-span-2 flex items-center gap-1.5 text-slate-700 min-w-0">
          <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${hex};"></span>
          <span class="font-semibold shrink-0">${zKey}</span>
          ${rLbl ? `<span class="text-[10px] text-slate-400 truncate">${rLbl}</span>` : ''}
        </div>
        <div class="text-right text-slate-500 whitespace-nowrap">${pMin}m</div>
        <div class="text-right whitespace-nowrap ${cMin >= pMin && pMin > 0 ? 'text-emerald-600 font-bold' : 'text-slate-800'}">${cMin}m</div>
        <div class="col-span-2 pl-3 flex flex-col gap-1">
          <!-- Planned Bar (soft neutral pill) -->
          <div class="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
            <div class="bg-slate-300/90 h-1.5 rounded-full transition-all" style="width: ${pWidth}%"></div>
          </div>
          <!-- Completed Bar (borderless rounded zone pill) -->
          <div class="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
            <div class="h-1.5 rounded-full transition-all" style="width: ${cWidth}%; background-color: ${hex};"></div>
          </div>
        </div>
      </div>
    `;
  }
  return rows;
}

function renderDisciplineTotalRows(zoneSummary, totals) {
  const sports = [
    { key: 'swimming', label: 'Natación', isSwim: true },
    { key: 'cycling', label: 'Ciclismo' },
    { key: 'running', label: 'Carrera a Pie' },
    { key: 'strength', label: 'Fuerza & Core', isStrength: true }
  ];

  let rows = '';
  sports.forEach(sp => {
    const d = zoneSummary[sp.key] || {};
    const pHours = d.planned_hours || 0;
    const cHours = d.completed_hours || 0;
    const pDist = d.planned_distance_formatted || (sp.isStrength ? '-' : '0 km');
    const cDist = d.completed_distance_formatted || (sp.isStrength ? '-' : '0 km');
    const pLoad = d.planned_load || 0;
    const cLoad = d.completed_load || 0;
    const pct = d.compliance_percent || 0;

    rows += `
      <tr class="hover:bg-slate-50 transition-colors">
        <td class="py-2.5 px-2 flex items-center gap-2">
          ${getSportBadge(sp.key, 'sm')}
          <span class="font-bold text-slate-900">${sp.label}</span>
        </td>
        <td class="py-2.5 px-2 text-right text-slate-500 font-mono">${pHours.toFixed(1)} h</td>
        <td class="py-2.5 px-2 text-right font-mono font-bold ${cHours >= pHours && pHours > 0 ? 'text-emerald-600' : 'text-slate-800'}">${cHours.toFixed(1)} h</td>
        <td class="py-2.5 px-2 text-right text-slate-500 font-mono">${pDist}</td>
        <td class="py-2.5 px-2 text-right font-mono font-bold ${!sp.isStrength ? 'text-[#0284c7]' : 'text-slate-400'}">${cDist}</td>
        <td class="py-2.5 px-2 text-right text-slate-500 font-mono">${pLoad} / <span class="text-amber-600">${cLoad}</span></td>
        <td class="py-2.5 px-2 text-right">
          <span class="px-2 py-0.5 rounded text-[10px] font-bold font-mono ${pct >= 90 ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-amber-50 text-amber-700 border border-amber-200'}">
            ${pct}%
          </span>
        </td>
      </tr>
    `;
  });

  // Total summary row
  const totPHours = totals.planned_hours || 0;
  const totCHours = totals.completed_hours || 0;
  const totPKm = totals.planned_km || 0;
  const totCKm = totals.completed_km || 0;
  const totPLoad = totals.planned_load || 0;
  const totCLoad = totals.completed_load || 0;
  const totPct = totPHours > 0 ? Math.round((totCHours / totPHours) * 100) : 100;

  rows += `
    <tr class="bg-slate-50 font-bold border-t-2 border-slate-300 text-slate-900">
      <td class="py-2.5 px-2 flex items-center gap-2 text-slate-900">
        <span class="text-amber-600 inline-flex items-center">${getTrophyIcon('sm')}</span>
        <span>TOTAL SEMANAL</span>
      </td>
      <td class="py-2.5 px-2 text-right text-slate-600 font-mono">${totPHours.toFixed(1)} h</td>
      <td class="py-2.5 px-2 text-right text-emerald-600 font-mono">${totCHours.toFixed(1)} h</td>
      <td class="py-2.5 px-2 text-right text-slate-600 font-mono">${totPKm} km</td>
      <td class="py-2.5 px-2 text-right text-[#0284c7] font-mono">${totCKm} km</td>
      <td class="py-2.5 px-2 text-right text-amber-600 font-mono">${totPLoad} / ${totCLoad} TSS</td>
      <td class="py-2.5 px-2 text-right">
        <span class="px-2 py-0.5 rounded text-[10px] font-mono bg-sky-50 text-sky-700 border border-sky-200">
          ${totPct}%
        </span>
      </td>
    </tr>
  `;

  return rows;
}

// Calendar Note Modal (Intervals.icu)
function openAddNoteModal(dateStr, dayName) {
  const modal = document.getElementById('note-modal');
  if (!modal) return;
  const dateInput = document.getElementById('input-note-date');
  if (dateInput) dateInput.value = dateStr;
  const titleInput = document.getElementById('input-note-title');
  if (titleInput) titleInput.value = '';
  const descInput = document.getElementById('input-note-desc');
  if (descInput) descInput.value = '';
  const sub = document.getElementById('note-modal-subtitle');
  if (sub) sub.textContent = `Se guardará automáticamente en Intervals.icu para el ${dayName} (${dateStr})`;
  modal.classList.remove('hidden');
  setTimeout(() => document.getElementById('input-note-title')?.focus(), 100);
}

function closeNoteModal() {
  const modal = document.getElementById('note-modal');
  if (modal) modal.classList.add('hidden');
}

async function submitCalendarNote() {
  const dateVal = document.getElementById('input-note-date')?.value;
  const titleVal = document.getElementById('input-note-title')?.value.trim();
  const descVal = document.getElementById('input-note-desc')?.value.trim();
  const btn = document.getElementById('btn-submit-note');

  if (!titleVal || !dateVal) return;

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<svg class="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> <span>Guardando en Intervals...</span>`;
  }

  try {
    const res = await fetch('/api/calendar/note', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: dateVal,
        name: titleVal,
        description: descVal
      })
    });
    const data = await res.json();
    if (res.ok && data.status === 'success') {
      closeNoteModal();
      await loadWeek(state.weekOffset);
    } else {
      alert(data.detail || 'No se pudo guardar la nota en Intervals.icu.');
    }
  } catch (err) {
    console.error('Error saving calendar note:', err);
    alert('Error al conectar con Intervals.icu.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<span>Guardar en Intervals.icu</span> <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg>`;
    }
  }
}

async function deleteNoteEvent(eventId) {
  if (!confirm('¿Deseas eliminar esta nota de tu calendario de Intervals.icu?')) return;
  try {
    const res = await fetch(`/api/calendar/event/${eventId}`, { method: 'DELETE' });
    if (res.ok) {
      await loadWeek(state.weekOffset);
    } else {
      alert('No se pudo eliminar la nota.');
    }
  } catch (err) {
    console.error('Error deleting calendar event:', err);
    alert('Error al eliminar la nota de Intervals.icu.');
  }
}

// Activity Modal (2-Phase Progressive Loading: Instant Telemetry + Async Gemini 3 Flash AI)
async function loadPendingActivityAI(activityId, refresh = false) {
  const modal = document.getElementById('activity-modal');
  try {
    const res = await fetch(`/api/activity/${activityId}/ai-analysis${refresh ? '?refresh=true' : ''}`);
    if (!res.ok) return;
    const aiPayload = await res.json();
    const cached = state.activityDetailCache && state.activityDetailCache[activityId];
    if (cached) {
      cached.coach_analysis = aiPayload.coach_analysis;
      if (aiPayload.season_phase) {
        cached.season_phase = aiPayload.season_phase;
        if (cached.activity) cached.activity.season_phase = aiPayload.season_phase;
      }
      cached.ai_pending = false;
      tcCacheSaveActivity(activityId, cached);
    }

    // Update ONLY the AI analysis section in-place if this same activity modal is still open (zero flicker!)
    if (
      modal &&
      !modal.classList.contains('hidden') &&
      state.currentModalActivity &&
      String(state.currentModalActivity.activity_id) === String(activityId)
    ) {
      const body = document.getElementById('coach-analysis-body');
      if (body && aiPayload.coach_analysis) {
        body.innerHTML = formatCoachReport(aiPayload.coach_analysis.content);
      }
      const metaEl = document.getElementById('coach-analysis-meta');
      if (metaEl && aiPayload.coach_analysis) {
        const ca = aiPayload.coach_analysis;
        const samples = state.currentModalActivity?.stream_profile?.samples_1hz || 0;
        const parts = [];
        if (ca.analyzed_1hz || samples > 0) parts.push(`Telemetría 1 Hz (${samples} s)`);
        parts.push(ca.source === 'gemini_ai' ? 'Gemini 3 Flash' : 'Motor Experto Fisiología');
        metaEl.textContent = parts.join(' • ');
      }
      const phasePill = document.getElementById('coach-analysis-phase-pill');
      if (phasePill && aiPayload.coach_analysis?.phase_name) {
        phasePill.textContent = aiPayload.coach_analysis.phase_name;
        phasePill.classList.remove('hidden');
      }
      const regenBtn = document.getElementById('btn-regen-ai-analysis');
      if (regenBtn) {
        regenBtn.classList.remove('hidden');
        regenBtn.disabled = false;
        regenBtn.innerHTML = `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg><span>Regenerar</span>`;
      }
    }
  } catch (err) {
    console.error('Error loading async AI analysis:', err);
    const body = document.getElementById('coach-analysis-body');
    if (body && state.currentModalActivity && String(state.currentModalActivity.activity_id) === String(activityId)) {
      body.innerHTML = `<div class="text-xs text-rose-600 py-2">No se pudo generar el análisis IA en este momento. Pulsa <b>Regenerar</b> para reintentarlo.</div>`;
    }
  }
}

async function openActivityModal(activityId) {
  const modal = document.getElementById('activity-modal');
  const content = document.getElementById('activity-modal-content');
  if (!modal || !content) return;

  modal.classList.remove('hidden');
  state.activityGearPanelOpen = false;
  state.showAllGearInPicker = false;
  const gearBtn = document.getElementById('btn-activity-gear');
  if (gearBtn) {
    gearBtn.classList.add('hidden');
    gearBtn.classList.remove('bg-sky-100', 'text-[#0284c7]', 'border-sky-300');
  }

  // 1. Instant Cache hit (< 5ms): memory first, then persistent localStorage!
  if (!state.activityDetailCache) state.activityDetailCache = {};
  let cachedDetail = state.activityDetailCache[activityId] || tcCacheGetActivity(activityId);
  if (cachedDetail && cachedDetail.activity) {
    state.activityDetailCache[activityId] = cachedDetail;
    renderActivityModalContent(cachedDetail);
    if (cachedDetail.ai_pending) {
      loadPendingActivityAI(activityId, false);
    }
    return;
  }

  // 2. Progressive 0ms preview from state.weekData while Phase-1 telemetry fetches (~0.9s)
  let foundAct = null;
  if (state.weekData && Array.isArray(state.weekData.days)) {
    for (const day of state.weekData.days) {
      const compList = day.completed || day.completed_activities || [];
      const match = compList.find(a => String(a.activity_id) === String(activityId));
      if (match) {
        foundAct = match;
        break;
      }
    }
  }

  if (foundAct) {
    const speedMps = foundAct.avg_speed_mps || 0;
    const paceStr = speedMps > 0 
      ? (foundAct.sport_type === 'swimming'
          ? `${Math.floor(100 / speedMps / 60)}:${Math.round((100 / speedMps) % 60).toString().padStart(2, '0')}/100m`
          : `${Math.floor(1000 / speedMps / 60)}:${Math.round((1000 / speedMps) % 60).toString().padStart(2, '0')}/km`)
      : null;

    const previewData = {
      activity: {
        ...foundAct,
        splits: foundAct.splits || []
      },
      efficiency: {
        ...(foundAct.efficiency || {}),
        fec: (foundAct.efficiency && foundAct.efficiency.fec != null)
          ? foundAct.efficiency.fec
          : (foundAct.avg_power && foundAct.avg_heart_rate ? Number((foundAct.avg_power / foundAct.avg_heart_rate).toFixed(2)) : null),
        iv: (foundAct.efficiency && foundAct.efficiency.iv != null)
          ? foundAct.efficiency.iv
          : ((foundAct.normalised_power || foundAct.normalized_power) && foundAct.avg_power ? Number(((foundAct.normalised_power || foundAct.normalized_power) / foundAct.avg_power).toFixed(3)) : null),
        fecp: (foundAct.efficiency && foundAct.efficiency.fecp != null)
          ? foundAct.efficiency.fecp
          : (speedMps && foundAct.avg_heart_rate ? Number(((speedMps * 60) / foundAct.avg_heart_rate).toFixed(2)) : null),
        pace_str: (foundAct.efficiency && foundAct.efficiency.pace_str) || paceStr,
        avg_swolf: foundAct.avg_swim_swolf || null,
        dps_meters: foundAct.distance_meters && foundAct.avg_swim_strokes ? (foundAct.distance_meters / foundAct.avg_swim_strokes).toFixed(2) : null
      },
      decoupling: {
        has_decoupling: false,
        diagnosis: "Sincronizando telemetría completa y cálculo de desacople aeróbico...",
        metric_name: foundAct.sport_type === 'cycling' ? 'Pw:HR' : 'Pa:HR'
      },
      coach_analysis: {
        content: ''
      },
      _isLoading: true
    };
    renderActivityModalContent(previewData);
  } else {
    content.innerHTML = `
      <div class="py-20 flex flex-col items-center justify-center text-slate-400">
        <svg class="animate-spin h-9 w-9 text-sky-400 mb-3" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg>
        <span class="text-sm font-medium">Cargando telemetría, laps y equipo...</span>
      </div>
    `;
  }

  // 3. Phase-1 Fast Telemetry Fetch (~0.9s cold, ~20ms warm -> chart, laps, decoupling, gear & period immediately!)
  try {
    const res = await fetch(`/api/activity/${activityId}?fast=true`);
    if (res.ok) {
      const data = await res.json();
      state.activityDetailCache[activityId] = data;
      if (!data.ai_pending) {
        tcCacheSaveActivity(activityId, data);
      }
      if (!modal.classList.contains('hidden')) {
        renderActivityModalContent(data);
      }
      // 4. Phase-2 Non-blocking Gemini 3 Flash 1 Hz Analysis (only if not yet cached!)
      if (data.ai_pending) {
        loadPendingActivityAI(activityId, false);
      }
    }
  } catch (err) {
    console.error('Error fetching activity details:', err);
    if (!foundAct) {
      content.innerHTML = `<div class="p-8 text-center text-rose-400">Error al cargar el análisis del entrenamiento.</div>`;
    }
  }
}

async function regenerateActivityAnalysis(activityId) {
  const btn = document.getElementById('btn-regen-ai-analysis');
  const body = document.getElementById('coach-analysis-body');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<svg class="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg><span>Analizando...</span>`;
  }
  if (body) {
    body.innerHTML = `
      <div class="flex items-center gap-2.5 py-4 text-purple-800 text-xs">
        <svg class="w-4 h-4 animate-spin text-purple-600 shrink-0" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg>
        <span>Regenerando análisis forense segundo a segundo (1 Hz) y periodo de temporada con Gemini 3 Flash...</span>
      </div>
    `;
  }
  await loadPendingActivityAI(activityId, true);
}
window.regenerateActivityAnalysis = regenerateActivityAnalysis;

// ==========================================
// Garmin Connect Gear Selector & Header Display (Cycling & Running)
// ==========================================
function formatGearKm(km) {
  if (km === undefined || km === null || isNaN(Number(km))) return '0 km';
  return `${Number(km).toLocaleString('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`;
}

function getGearShoeIcon(size = 'sm') {
  const dim = size === 'lg' ? 'w-6 h-6' : (size === 'md' ? 'w-5 h-5' : (size === 'xs' ? 'w-3.5 h-3.5' : 'w-4 h-4'));
  // Distinct minimalist racing shoe silhouette (curved rocker sole + sculpted collar + 3 laces)
  return `<svg class="${dim} inline-block shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2 16.5c0-1.2.4-2.8 1.2-4.6l1.3-2.9c.3-.6 1-.8 1.5-.4 1 .9 2.3 1.4 3.6 1.2 1.3-.2 2.4-1 3.1-2.1.3-.5 1-.6 1.5-.2l3.8 3.2c1.4 1.1 3.2 1.7 4 2.5.4.4.5 1.1.3 1.8-.3 1.1-1.3 2-2.8 2.2-3.4.5-8.4.6-13.2.4-2.4-.1-4.3-.3-4.3-1.1Z"/><path d="M2.2 15.2c4.4.6 9.8.6 14.8.1 2.2-.2 4-.7 5.2-1.4"/><path d="M12.6 8.8l1.6-1.2"/><path d="M14.6 10.4l1.6-1.2"/><path d="M16.6 12l1.4-1"/></svg>`;
}
window.getGearShoeIcon = getGearShoeIcon;

function renderAssignedGearUnderHeader(act) {
  if (!act || !['cycling', 'running'].includes(act.sport_type)) return '';
  const gearList = Array.isArray(act.gear) ? act.gear : [];
  if (gearList.length === 0) return '';

  const pillsHtml = gearList.map(g => {
    const isBike = g.gear_type === 'bike';
    const isShoe = g.gear_type === 'shoes';
    const iconHtml = isBike
      ? `<span class="text-[#d97706] inline-flex items-center">${getSportIcon('cycling', 'sm')}</span>`
      : (isShoe
          ? `<span class="text-[#059669] inline-flex items-center">${getGearShoeIcon('sm')}</span>`
          : `<span class="text-slate-500 inline-flex items-center">${getGearShoeIcon('sm')}</span>`);
    const safeName = String(g.name || 'Equipo').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const kmStr = formatGearKm(g.distance_km);
    const pillTone = isBike
      ? 'bg-amber-50/70 border-amber-200/80 hover:border-amber-300'
      : 'bg-emerald-50/70 border-emerald-200/80 hover:border-emerald-300';

    return `
      <button type="button" onclick="toggleActivityGearPanel()" title="Cambiar equipo asignado"
              class="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border ${pillTone} text-xs transition-colors shadow-2xs">
        ${iconHtml}
        <span class="font-semibold text-slate-800">${safeName}</span>
        <span class="text-[11px] font-mono text-slate-600 bg-white/90 px-1.5 py-0.5 rounded border border-slate-200/80">${kmStr}</span>
      </button>
    `;
  }).join('');

  return `
    <div id="activity-assigned-gear-row" class="mt-3 pt-2.5 border-t border-slate-100 flex flex-wrap items-center gap-2">
      ${pillsHtml}
    </div>
  `;
}

async function fetchGearCatalog(forceRefresh = false) {
  if (!forceRefresh && Array.isArray(state.gearCatalog) && state.gearCatalog.length > 0) {
    return state.gearCatalog;
  }
  const res = await fetch(`/api/gear${forceRefresh ? '?refresh=true' : ''}`);
  if (!res.ok) throw new Error('No se pudo cargar el equipo de Garmin Connect');
  const data = await res.json();
  state.gearCatalog = Array.isArray(data.gear) ? data.gear : [];
  state.gearError = data.error || null;
  return state.gearCatalog;
}

function updateGearButtonAppearance() {
  const btn = document.getElementById('btn-activity-gear');
  if (!btn) return;
  if (state.activityGearPanelOpen) {
    btn.classList.add('bg-sky-100', 'text-[#0284c7]', 'border-sky-300');
  } else {
    btn.classList.remove('bg-sky-100', 'text-[#0284c7]', 'border-sky-300');
  }
}

async function toggleActivityGearPanel(forceState) {
  const panel = document.getElementById('activity-gear-panel');
  if (!panel) return;
  const willShow = typeof forceState === 'boolean' ? forceState : panel.classList.contains('hidden');
  state.activityGearPanelOpen = willShow;
  updateGearButtonAppearance();

  if (!willShow) {
    panel.classList.add('hidden');
    return;
  }

  panel.classList.remove('hidden');
  const listEl = document.getElementById('activity-gear-list');
  if (listEl && (!Array.isArray(state.gearCatalog) || state.gearCatalog.length === 0)) {
    listEl.innerHTML = `
      <div class="flex items-center gap-2 py-3 text-xs text-slate-500">
        <svg class="w-4 h-4 animate-spin text-[#0284c7]" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg>
        <span>Cargando tu equipo desde Garmin Connect...</span>
      </div>
    `;
  }

  try {
    await fetchGearCatalog(false);
    renderActivityGearPickerList();
  } catch (err) {
    console.error('Error loading Garmin gear catalog:', err);
    if (listEl) {
      listEl.innerHTML = `<div class="text-xs text-rose-600 py-2">No se pudo cargar el equipo de Garmin Connect.</div>`;
    }
  }
}
window.toggleActivityGearPanel = toggleActivityGearPanel;

async function refreshGearCatalog() {
  const statusEl = document.getElementById('activity-gear-status');
  if (statusEl) statusEl.innerHTML = `<span class="text-sky-700">Actualizando desde Garmin Connect...</span>`;
  try {
    await fetchGearCatalog(true);
    renderActivityGearPickerList();
    if (statusEl) statusEl.innerHTML = `<span class="text-emerald-700">Lista actualizada desde Garmin Connect</span>`;
  } catch (err) {
    if (statusEl) statusEl.innerHTML = `<span class="text-rose-600">Error al actualizar lista</span>`;
  }
}
window.refreshGearCatalog = refreshGearCatalog;

function toggleShowAllGear() {
  state.showAllGearInPicker = !state.showAllGearInPicker;
  renderActivityGearPickerList();
}
window.toggleShowAllGear = toggleShowAllGear;

function renderActivityGearPickerList() {
  const listEl = document.getElementById('activity-gear-list');
  const toggleAllBtn = document.getElementById('btn-toggle-all-gear');
  const act = state.currentModalActivity;
  if (!listEl || !act) return;

  const catalog = Array.isArray(state.gearCatalog) ? state.gearCatalog : [];
  const assigned = Array.isArray(act.gear) ? act.gear : [];
  const assignedCleanSet = new Set(assigned.map(g => String(g.uuid_clean || g.uuid || '').replace(/-/g, '').toLowerCase()));

  const expectedType = act.sport_type === 'cycling' ? 'bike' : 'shoes';
  const filtered = state.showAllGearInPicker
    ? catalog
    : catalog.filter(g => g.gear_type === expectedType || assignedCleanSet.has(g.uuid_clean));

  if (toggleAllBtn) {
    toggleAllBtn.textContent = state.showAllGearInPicker
      ? (expectedType === 'bike' ? 'Solo bicicletas' : 'Solo zapatillas')
      : `Ver todo el equipo (${catalog.length})`;
  }

  if (filtered.length === 0) {
    const errMsg = state.gearError
      ? `<div class="text-xs text-rose-600 py-2 space-y-1">
           <p class="font-semibold">${String(state.gearError).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
           <button type="button" onclick="closeActivityModal(); openSettingsModal();" class="underline text-[#0284c7] font-semibold">Abrir Ajustes para reconectar Garmin</button>
         </div>`
      : `<div class="text-xs text-slate-500 py-2">No se encontró equipo activo de este tipo en Garmin Connect.</div>`;
    listEl.innerHTML = errMsg;
    return;
  }

  const rowsHtml = filtered.map(g => {
    const cleanId = String(g.uuid_clean || g.uuid || '').replace(/-/g, '').toLowerCase();
    const isSelected = assignedCleanSet.has(cleanId);
    const isBike = g.gear_type === 'bike';
    const iconHtml = isBike
      ? `<span class="text-[#d97706]">${getSportIcon('cycling', 'sm')}</span>`
      : `<span class="text-[#059669]">${getGearShoeIcon('sm')}</span>`;
    const safeName = String(g.name || 'Equipo').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const kmStr = formatGearKm(g.distance_km);
    const maxKmHint = (g.max_distance_km && g.max_distance_km > 0 && g.max_distance_km < 50000)
      ? `<span class="text-[10px] text-slate-400 font-mono">/ ${Number(g.max_distance_km).toLocaleString('es-ES', { maximumFractionDigits: 0 })} km</span>`
      : '';

    const rowCls = isSelected
      ? 'bg-sky-50 border-sky-300 ring-1 ring-sky-200'
      : 'bg-white border-slate-200 hover:bg-slate-50 hover:border-slate-300';

    return `
      <button type="button" onclick="selectActivityGear('${act.activity_id}', '${g.uuid}')"
              class="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg border ${rowCls} text-left transition-all">
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${isSelected ? 'bg-[#0284c7] border-[#0284c7] text-white' : 'border-slate-300 bg-white'}">
            ${isSelected ? '<svg class="w-2.5 h-2.5" fill="none" stroke="currentColor" stroke-width="3" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>' : ''}
          </span>
          ${iconHtml}
          <span class="text-xs font-semibold text-slate-800 truncate">${safeName}</span>
        </div>
        <div class="flex items-baseline gap-1 shrink-0">
          <span class="text-xs font-mono font-semibold text-slate-700">${kmStr}</span>
          ${maxKmHint}
        </div>
      </button>
    `;
  }).join('');

  listEl.innerHTML = `<div class="space-y-1.5">${rowsHtml}</div>`;
}

async function selectActivityGear(activityId, gearUuid) {
  const act = state.currentModalActivity;
  const statusEl = document.getElementById('activity-gear-status');
  const listEl = document.getElementById('activity-gear-list');
  if (!act) return;

  const targetClean = String(gearUuid || '').replace(/-/g, '').toLowerCase();
  const catalog = Array.isArray(state.gearCatalog) ? state.gearCatalog : [];
  const clickedItem = catalog.find(g => String(g.uuid_clean || g.uuid || '').replace(/-/g, '').toLowerCase() === targetClean);
  const clickedType = clickedItem ? clickedItem.gear_type : (act.sport_type === 'cycling' ? 'bike' : 'shoes');

  const currentAssigned = Array.isArray(act.gear) ? act.gear : [];
  const isAlreadyAssigned = currentAssigned.some(g => String(g.uuid_clean || g.uuid || '').replace(/-/g, '').toLowerCase() === targetClean);

  let nextUuids = [];
  if (isAlreadyAssigned) {
    // Clicking already-selected gear unassigns it
    nextUuids = currentAssigned
      .filter(g => String(g.uuid_clean || g.uuid || '').replace(/-/g, '').toLowerCase() !== targetClean)
      .map(g => g.uuid);
  } else {
    // Replace any gear of the same type (e.g. swap shoes or swap bike), keep gear of other types if any
    nextUuids = currentAssigned
      .filter(g => g.gear_type !== clickedType)
      .map(g => g.uuid);
    nextUuids.push(gearUuid);
  }

  if (listEl) listEl.classList.add('opacity-60', 'pointer-events-none');
  if (statusEl) {
    statusEl.innerHTML = `
      <span class="inline-flex items-center gap-1.5 text-sky-700 font-medium">
        <svg class="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg>
        Guardando equipo en Garmin Connect y en la app...
      </span>
    `;
  }

  try {
    const res = await fetch(`/api/activity/${activityId}/gear`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gear_uuids: nextUuids }),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.detail || 'Error al guardar equipo');

    // Update catalog & assigned gear across caches
    if (Array.isArray(payload.catalog) && payload.catalog.length > 0) {
      state.gearCatalog = payload.catalog;
    }
    const newGear = Array.isArray(payload.gear) ? payload.gear : [];
    act.gear = newGear;
    if (state.activityDetailCache && state.activityDetailCache[activityId]?.activity) {
      state.activityDetailCache[activityId].activity.gear = newGear;
      tcCacheSaveActivity(activityId, state.activityDetailCache[activityId]);
    }

    // Also update accumulated km on any other cached activities in memory
    if (Array.isArray(state.gearCatalog) && state.activityDetailCache) {
      const catByClean = {};
      state.gearCatalog.forEach(item => { catByClean[item.uuid_clean] = item; });
      Object.values(state.activityDetailCache).forEach(det => {
        if (det?.activity && Array.isArray(det.activity.gear)) {
          det.activity.gear = det.activity.gear.map(g => catByClean[g.uuid_clean] || g);
        }
      });
    }

    // Re-render header assigned gear row in-place without flashing the whole modal
    const headerBox = document.getElementById('activity-modal-header');
    if (headerBox) {
      const oldRow = document.getElementById('activity-assigned-gear-row');
      if (oldRow) oldRow.remove();
      const newHtml = renderAssignedGearUnderHeader(act);
      if (newHtml) headerBox.insertAdjacentHTML('beforeend', newHtml);
    }

    renderActivityGearPickerList();
    if (statusEl) {
      statusEl.innerHTML = payload.garmin_synced
        ? `<span class="text-emerald-700 font-semibold">✓ ${payload.message}</span>`
        : `<span class="text-amber-700 font-semibold">${payload.message}</span>`;
    }
  } catch (err) {
    console.error('Error assigning gear:', err);
    if (statusEl) {
      statusEl.innerHTML = `<span class="text-rose-600 font-semibold">Error: ${err.message}</span>`;
    }
  } finally {
    if (listEl) listEl.classList.remove('opacity-60', 'pointer-events-none');
  }
}
window.selectActivityGear = selectActivityGear;

// ==========================================
// Device Laps & Timeline Visualization Helpers
// ==========================================
function formatLapDuration(seconds) {
  if (!seconds || seconds <= 0) return '0s';
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h}h ${remM}m`;
  }
  if (m > 0) {
    return `${m}:${s.toString().padStart(2, '0')}`;
  }
  return `${s}s`;
}

function formatPace(speedMps) {
  if (!speedMps || speedMps <= 0) return '--:--';
  const paceSec = 1000 / speedMps;
  const m = Math.floor(paceSec / 60);
  const s = Math.round(paceSec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatSwimPace(speedMps) {
  if (!speedMps || speedMps <= 0) return '--:--';
  const paceSec = 100 / speedMps;
  const m = Math.floor(paceSec / 60);
  const s = Math.round(paceSec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatLapDistance(meters, sportType) {
  if (!meters || meters <= 0) return '0 m';
  if (sportType === 'swimming') {
    return `${Math.round(meters)} m`;
  }
  if (meters < 1000) {
    return `${Math.round(meters)} m`;
  }
  return `${(meters / 1000).toFixed(2)} km`;
}

function toggleLapsTable() {
  const el = document.getElementById('laps-table-wrapper');
  const btn = document.getElementById('btn-toggle-laps-table');
  if (!el) return;
  if (el.classList.contains('hidden')) {
    el.classList.remove('hidden');
    if (btn) btn.textContent = 'Ocultar Tabla ▴';
  } else {
    el.classList.add('hidden');
    if (btn) btn.textContent = 'Ver Tabla ▾';
  }
}
window.toggleLapsTable = toggleLapsTable;

function renderProportionalLapsSection(act) {
  if (!act || act.sport_type === 'strength') return '';
  if (!act.splits || act.splits.length === 0) return '';
  const splits = act.splits;
  const sportType = act.sport_type || 'running';
  const isCycling = sportType === 'cycling';
  const isRunning = sportType === 'running';
  const isSwim = sportType === 'swimming';

  const ftp = state.athleteStatus?.thresholds?.ftp || 348;
  const totalDuration = splits.reduce((acc, s) => acc + (s.duration_seconds || 0), 0) || act.duration_seconds || 1;
  const totalDist = act.distance_meters || splits.reduce((acc, s) => acc + (s.distance_meters || 0), 0) || 0;

  let primaryLabel = isCycling ? 'Potencia (W)' : (isRunning ? 'Ritmo (min/km)' : (isSwim ? 'Ritmo (min/100m)' : 'Velocidad'));
  let primaryColorClass = isCycling ? 'text-[#d97706]' : (isRunning ? 'text-[#059669]' : (isSwim ? 'text-[#00a8cc]' : 'text-[#0284c7]'));
  let badgeColorClass = isCycling ? 'border-amber-200 bg-amber-50 text-amber-700 font-semibold' : (isRunning ? 'border-emerald-200 bg-emerald-50 text-emerald-700 font-semibold' : 'border-sky-200 bg-sky-50 text-[#00a8cc] font-semibold');

  // Build blocks in the exact same structure as Planned Workouts so the SVG chart & floating card work identically
  const hMap = { 1: 38, 2: 60, 3: 78, 4: 92, 5: 110, 6: 128, 7: 140 };
  const lapBlocks = splits.map((s, idx) => {
    const durSec = Math.max(1, s.duration_seconds || 0);
    const distM = s.distance_meters || 0;
    const lapNum = s.lap_index || (idx + 1);
    const isRestLap = isSwim && distM <= 0;

    const zInfo = isRestLap
      ? { zone: 'rest', name: INTERVALS_ZONE_NAMES.rest, color: INTERVALS_COLORS.rest }
      : (window.getLapZoneInfo ? window.getLapZoneInfo(sportType, s, ftp) : { zone: 2, name: INTERVALS_ZONE_NAMES[2], color: INTERVALS_COLORS[2] });

    const zNum = zInfo.zone;
    const color = zInfo.color || INTERVALS_COLORS[zNum] || INTERVALS_COLORS[2];

    let primaryVal = '--';
    let shortLabel = '';
    let barHeight = hMap[zNum] || 60;

    if (isRestLap) {
      primaryVal = `Descanso (${formatLapDuration(durSec)})`;
      shortLabel = `${Math.round(durSec)}s`;
      barHeight = 14;
    } else if (isCycling) {
      const pwr = s.avg_power ? Math.round(s.avg_power) : (s.normalised_power ? Math.round(s.normalised_power) : 0);
      const pct = Math.round((pwr / ftp) * 100);
      primaryVal = pwr > 0 ? `${pwr} W (${pct}% FTP)` : '-- W';
      shortLabel = pwr > 0 ? `${pwr}W` : `L${lapNum}`;
      barHeight = pwr > 0 ? Math.min(142, Math.max(22, Math.round((pct / 100) * 92))) : (hMap[zNum] || 60);
    } else if (isRunning) {
      const paceFormatted = s.avg_speed_mps ? formatPace(s.avg_speed_mps) : '--:--';
      primaryVal = s.avg_speed_mps ? `${paceFormatted} min/km` : '--:--';
      shortLabel = s.avg_speed_mps ? `${paceFormatted}` : `L${lapNum}`;
      barHeight = hMap[zNum] || 60;
    } else if (isSwim) {
      const paceFormatted = s.avg_speed_mps ? formatSwimPace(s.avg_speed_mps) : '--:--';
      primaryVal = s.avg_speed_mps ? `${paceFormatted} min/100m` : '--:--';
      shortLabel = s.avg_speed_mps ? `${paceFormatted}` : `${Math.round(distM)}m`;
      barHeight = hMap[zNum] || 60;
    } else {
      primaryVal = s.avg_speed_mps ? `${(s.avg_speed_mps * 3.6).toFixed(1)} km/h` : '--';
      shortLabel = `L${lapNum}`;
    }

    const avgHr = s.avg_heart_rate ? Math.round(s.avg_heart_rate) : null;
    const maxHr = s.max_heart_rate ? Math.round(s.max_heart_rate) : null;

    const blockObj = {
      duration: durSec,
      distance: Math.round(distM),
      zone: zNum,
      color: color,
      zoneName: zInfo.name,
      label: `Lap #${lapNum} • ${formatLapDistance(distM, sportType)}`,
      shortLabel: shortLabel,
      isRamp: false,
      heightStart: barHeight,
      heightEnd: barHeight,
      isRest: isRestLap,
      isMax: zNum === 7,
      repInfo: null,
      avgHr: avgHr,
      maxHr: maxHr,
      recordedPrimary: primaryVal,
      _explicitZone: true
    };

    // Enrich with zone target ranges, then prepend the recorded value so the floating card shows both!
    enrichBlockTargetDetails(blockObj, sportType);
    const zoneTargetRange = blockObj.targetRange;
    blockObj.targetMetricType = isCycling ? 'Potencia Media Lap' : (isRunning ? 'Ritmo Medio Lap' : 'Ritmo Medio Lap');
    blockObj.targetRange = primaryVal;
    blockObj.targetSubtext = zoneTargetRange ? `Rango de la zona (${zInfo.name.split(' ')[0]}): ${zoneTargetRange}` : blockObj.targetSubtext;

    if (!isSwim) {
      blockObj.secondaryLabel = 'Pulso Registrado';
      blockObj.secondaryTarget = avgHr ? `${avgHr} ppm media${maxHr ? ` (máx ${maxHr} ppm)` : ''}` : 'Sin datos de FC';
      blockObj.secondaryIcon = '❤️';
    } else if (s.splits_100m && s.splits_100m.length > 1) {
      blockObj.secondaryLabel = 'Parciales 100m';
      blockObj.secondaryTarget = s.splits_100m.map(sp => sp.duration_formatted || sp.time_formatted).join(' • ');
      blockObj.secondaryIcon = '⏱️';
    }

    return blockObj;
  });

  // Save globally so hovering/clicking any lap opens the interactive floating card
  window._currentWorkoutBlocks = lapBlocks;

  // Build SVG Stepped Chart (identical coordinate system to renderPlannedWorkoutChart)
  const svgWidth = 1000;
  const svgHeight = 165;
  const baselineY = 140;
  const threshY = baselineY - 92;
  const plotWidth = (!isSwim) ? 950 : 1000; // Reserve 50px on the right for HR Y-axis in cycling/running

  let currentX = 0;
  const stepElements = [];
  const hrPoints = [];

  // Determine HR scale for right Y-axis (Cycling & Running)
  const validHrs = lapBlocks.map(b => b.avgHr).filter(h => h !== null && h > 0);
  const minHrVal = validHrs.length ? Math.max(80, Math.min(...validHrs) - 12) : 100;
  const maxHrVal = validHrs.length ? Math.min(205, Math.max(...validHrs) + 10) : 180;
  const hrSpan = Math.max(20, maxHrVal - minHrVal);

  function hrToY(hr) {
    const ratio = (hr - minHrVal) / hrSpan;
    const clamped = Math.max(0, Math.min(1, ratio));
    return baselineY - 12 - (clamped * 114);
  }

  // Helper for crisp Image-2 borderless top-rounded vertical bar path (aspect-ratio compensated for 1000x165 viewBox)
  function buildTopRoundedBarPath(x, y, w, h, rxMax = 7.5, ryMax = 4.5) {
    const gap = w > 6 ? 2.2 : (w > 2.8 ? 1.0 : 0);
    const bx = x + gap / 2;
    const bw = Math.max(1.2, w - gap);
    const rx = Math.min(rxMax, bw / 2);
    const ry = Math.min(ryMax, h / 2);
    const bottom = y + h;
    return `M ${bx.toFixed(1)},${bottom.toFixed(1)} L ${bx.toFixed(1)},${(y + ry).toFixed(1)} Q ${bx.toFixed(1)},${y.toFixed(1)} ${(bx + rx).toFixed(1)},${y.toFixed(1)} L ${(bx + bw - rx).toFixed(1)},${y.toFixed(1)} Q ${(bx + bw).toFixed(1)},${y.toFixed(1)} ${(bx + bw).toFixed(1)},${(y + ry).toFixed(1)} L ${(bx + bw).toFixed(1)},${bottom.toFixed(1)} Z`;
  }

  lapBlocks.forEach((b, idx) => {
    const blockW = (b.duration / totalDuration) * plotWidth;
    const x = currentX;
    currentX += blockW;

    const y = baselineY - b.heightStart;
    const h = b.heightStart;
    const barPath = buildTopRoundedBarPath(x, y, blockW, h);

    stepElements.push(`
      <path d="${barPath}" fill="${b.color}" fill-opacity="0.92" stroke="none"
        class="transition-opacity hover:opacity-100 opacity-95 cursor-pointer"
        onmouseenter="window.showWorkoutStepTip(event, ${idx})"
        onmousemove="window.moveWorkoutStepTip(event)"
        onmouseleave="window.hideWorkoutStepTip()"
        onclick="window.showWorkoutStepTip(event, ${idx})" />
    `);

    if (blockW > 38 && b.shortLabel) {
      const midX = x + blockW / 2;
      const textY = Math.min(baselineY - 6, y + 14);
      stepElements.push(`
        <text x="${midX.toFixed(1)}" y="${textY.toFixed(1)}" text-anchor="middle" fill="#ffffff" font-size="9.5" font-weight="bold" font-family="monospace" pointer-events="none" opacity="0.95">${b.shortLabel}</text>
      `);
    }

    if (!isSwim && b.avgHr && b.avgHr > 0) {
      const midX = x + blockW / 2;
      const hrY = hrToY(b.avgHr);
      hrPoints.push({ x: midX, xStart: x, xEnd: x + blockW, y: hrY, hr: b.avgHr, idx });
    }
  });

  // Build HR Line & Right Y-Axis for Cycling and Running
  let hrOverlaySvg = '';
  if (!isSwim && hrPoints.length > 0) {
    const polyPts = hrPoints.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const midHrTick = Math.round((minHrVal + maxHrVal) / 2);
    const yTopHr = hrToY(maxHrVal);
    const yMidHr = hrToY(midHrTick);
    const yBotHr = hrToY(minHrVal);

    const circlesSvg = hrPoints.map(p => `
      <ellipse cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" rx="5.0" ry="3.0" fill="#ef4444" stroke="#ffffff" stroke-width="1.6" vector-effect="non-scaling-stroke"
        class="cursor-pointer"
        onmouseenter="window.showWorkoutStepTip(event, ${p.idx})"
        onmousemove="window.moveWorkoutStepTip(event)"
        onmouseleave="window.hideWorkoutStepTip()"
        onclick="window.showWorkoutStepTip(event, ${p.idx})" />
    `).join('');

    hrOverlaySvg = `
      <!-- Right Y-Axis Labels for Heart Rate (Borderless Editorial Style) -->
      <text x="${svgWidth - 3}" y="${yTopHr + 3}" text-anchor="end" fill="#dc2626" font-size="9" font-family="monospace" font-weight="600">${Math.round(maxHrVal)} ppm</text>
      <text x="${svgWidth - 3}" y="${yMidHr + 3}" text-anchor="end" fill="#ef4444" font-size="8.5" font-family="monospace" opacity="0.85">${midHrTick} ppm</text>
      <text x="${svgWidth - 3}" y="${yBotHr + 3}" text-anchor="end" fill="#f87171" font-size="8.5" font-family="monospace" opacity="0.85">${Math.round(minHrVal)} ppm</text>

      <!-- Heart Rate Line across Laps -->
      <polyline fill="none" stroke="#ffffff" stroke-width="4.2" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round" points="${polyPts}" opacity="0.88" pointer-events="none" />
      <polyline fill="none" stroke="#ef4444" stroke-width="2.2" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round" points="${polyPts}" pointer-events="none" />
      ${circlesSvg}
    `;
  }

  // Zone Distribution Ribbon & Legend Pills across active laps
  // For SWIMMING: aggregate by DISTANCE (meters); for all other sports: aggregate by TIME (minutes)
  const zAgg = {};
  let activeTotalSecs = 0;
  let activeTotalMeters = 0;
  lapBlocks.forEach(b => {
    if (b.isRest) return;
    if (isSwim && (!b.distance || b.distance <= 0)) return;
    const key = `Z${b.zone || 2}`;
    if (!zAgg[key]) {
      zAgg[key] = { zone: b.zone || 2, name: b.zoneName || key, color: b.color, secs: 0, meters: 0 };
    }
    zAgg[key].secs += b.duration;
    zAgg[key].meters += (b.distance || 0);
    activeTotalSecs += b.duration;
    activeTotalMeters += (b.distance || 0);
  });

  const useSwimDistance = isSwim && activeTotalMeters > 0;
  const sortedZones = Object.values(zAgg).sort((a, b) => (a.zone || 0) - (b.zone || 0));
  const ribbonSegments = sortedZones.map(item => {
    if (useSwimDistance) {
      const pct = Math.round((item.meters / activeTotalMeters) * 100);
      const mVal = Math.round(item.meters);
      return `<div style="width: ${(item.meters / activeTotalMeters * 100).toFixed(1)}%; background-color: ${item.color};" class="h-2.5 first:rounded-l-full last:rounded-r-full transition-opacity hover:opacity-85" title="${item.name}: ${mVal} m (${pct}%)"></div>`;
    }
    const pct = Math.round((item.secs / (activeTotalSecs || 1)) * 100);
    const mins = Math.round(item.secs / 60);
    return `<div style="width: ${(item.secs / (activeTotalSecs || 1) * 100).toFixed(1)}%; background-color: ${item.color};" class="h-2.5 first:rounded-l-full last:rounded-r-full transition-opacity hover:opacity-85" title="${item.name}: ${mins}m (${pct}%)"></div>`;
  });

  const legendPills = sortedZones.map(item => {
    if (useSwimDistance) {
      const pct = Math.round((item.meters / activeTotalMeters) * 100);
      const mVal = Math.round(item.meters);
      return `
        <div class="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-50/90 border border-slate-200/70 text-[11px] font-mono">
          <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${item.color};"></span>
          <span class="font-semibold text-slate-800">${item.name}</span>
          <span class="text-slate-500">${mVal} m <span class="text-slate-400">(${pct}%)</span></span>
        </div>
      `;
    }
    const pct = Math.round((item.secs / (activeTotalSecs || 1)) * 100);
    const mins = Math.round(item.secs / 60);
    return `
      <div class="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-50/90 border border-slate-200/70 text-[11px] font-mono">
        <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${item.color};"></span>
        <span class="font-semibold text-slate-800">${item.name}</span>
        <span class="text-slate-500">${mins}m <span class="text-slate-400">(${pct}%)</span></span>
      </div>
    `;
  });

  // Table rows for collapsible full breakdown
  const tableRowsHtml = splits.map((s, idx) => {
    const lapNum = s.lap_index || (idx + 1);
    const durSec = s.duration_seconds || 0;
    const durPct = ((durSec / totalDuration) * 100).toFixed(1);
    const durFormatted = formatLapDuration(durSec);
    const distFormatted = formatLapDistance(s.distance_meters, act.sport_type);
    const hrVal = s.avg_heart_rate ? `${Math.round(s.avg_heart_rate)} bpm` : '--';
    const maxHrLapVal = s.max_heart_rate ? `${Math.round(s.max_heart_rate)} bpm` : '--';

    let primaryVal = '--';
    if (isCycling) {
      primaryVal = s.avg_power ? `${Math.round(s.avg_power)} W` : '--';
    } else if (isRunning) {
      primaryVal = s.avg_speed_mps ? `${formatPace(s.avg_speed_mps)} /km` : '--';
    } else if (isSwim) {
      primaryVal = s.avg_speed_mps ? `${formatSwimPace(s.avg_speed_mps)} /100m` : '--';
    } else {
      primaryVal = s.avg_speed_mps ? `${(s.avg_speed_mps * 3.6).toFixed(1)} km/h` : '--';
    }

    const swimSplitsSub = (s.splits_100m && s.splits_100m.length > 1) ? `
      <div class="mt-1.5 flex flex-wrap gap-1">
        ${s.splits_100m.map(sp => `
          <span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-700 font-mono">
            100m #${sp.split_index || sp.split_num}: <b>${sp.duration_formatted || sp.time_formatted}</b> (${sp.avg_heart_rate ? `${sp.avg_heart_rate} bpm` : '--'})
          </span>
        `).join('')}
      </div>
    ` : '';

    return `
      <tr class="border-b border-slate-100 hover:bg-slate-50 text-xs font-mono">
        <td class="py-2 px-2.5 font-bold text-slate-800">L${lapNum}</td>
        <td class="py-2 px-2.5 text-slate-600">${durFormatted} <span class="text-[10px] text-slate-400">(${durPct}%)</span></td>
        <td class="py-2 px-2.5 text-slate-600">${distFormatted}${swimSplitsSub}</td>
        <td class="py-2 px-2.5 font-bold ${primaryColorClass}">${primaryVal}</td>
        <td class="py-2 px-2.5 text-rose-600 font-semibold">${hrVal}</td>
        <td class="py-2 px-2.5 text-rose-700">${maxHrLapVal}</td>
      </tr>
    `;
  }).join('');

  return `
    <div class="mb-6 p-4 sm:p-5 rounded-2xl bg-white border border-slate-200/80 shadow-[0_1px_3px_rgba(15,23,42,0.04)]">
      <!-- Chart Header & Metrics -->
      <div class="flex items-center justify-between pb-3 mb-3 border-b border-slate-100 flex-wrap gap-2">
        <div class="flex items-center gap-2.5">
          ${getSportBadge(act.sport_type, 'md')}
          <div>
            <h3 class="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
              Estructura de Laps Realizados (${splits.length} laps)
              <span class="text-[10px] px-2 py-0.5 rounded-full font-mono font-medium bg-sky-50 text-[#0284c7] border border-sky-200/70">Zonas &amp; Tiempo</span>
            </h3>
            <p class="text-[11px] text-slate-400">Eje X proporcional al tiempo • ${isCycling ? 'Zonas por Potencia (W) + Línea de Pulso (eje Y der.)' : (isRunning ? 'Zonas por Ritmo (min/km) + Línea de Pulso (eje Y der.)' : 'Zonas por Ritmo (min/100m)')} • Pulsa en un lap para ver detalles.</p>
          </div>
        </div>
        <div class="flex items-center gap-2">
          ${!isSwim ? `
            <span class="text-[10px] font-mono px-2.5 py-0.5 rounded-full bg-rose-50 text-rose-600 border border-rose-200/70 font-semibold flex items-center gap-1.5">
              <span class="w-2 h-2 rounded-full bg-rose-500 inline-block"></span> Pulso (FC)
            </span>
          ` : ''}
          <span class="text-[10px] font-mono px-2.5 py-0.5 rounded-full border ${badgeColorClass}">
            Total: ${formatLapDuration(totalDuration)}
          </span>
          <button type="button" onclick="toggleLapsTable()" id="btn-toggle-laps-table" class="text-[11px] font-mono px-2.5 py-1 rounded-full bg-slate-50 hover:bg-slate-100 text-[#0284c7] border border-slate-200/80 transition-colors">
            Ver Tabla ▾
          </button>
        </div>
      </div>

      <!-- SVG Stepped Chart (Borderless Rounded-Cap Editorial Style + Right Y-Axis HR Line) -->
      <div class="relative bg-white pt-1 pb-1 overflow-hidden">
        <svg viewBox="0 0 ${svgWidth} ${svgHeight}" class="w-full h-44 sm:h-52 overflow-visible select-none" preserveAspectRatio="none">
          <!-- Reference Grid lines -->
          <line x1="0" y1="${threshY}" x2="${plotWidth}" y2="${threshY}" stroke="#d97706" stroke-dasharray="3,4" stroke-width="1" opacity="0.55" />
          <text x="${plotWidth - 6}" y="${threshY - 4}" text-anchor="end" fill="#d97706" font-size="8.5" font-family="monospace" font-weight="600" opacity="0.85">100% Umbral / ${isCycling ? 'FTP' : (isSwim ? 'CSS' : 'Ritmo')}</text>

          <line x1="0" y1="${baselineY - 46}" x2="${plotWidth}" y2="${baselineY - 46}" stroke="#cbd5e1" stroke-dasharray="2,4" stroke-width="0.8" opacity="0.65" />
          <text x="${plotWidth - 6}" y="${baselineY - 50}" text-anchor="end" fill="#94a3b8" font-size="8.5" font-family="monospace">50%</text>

          <!-- Baseline ground (clean hairline) -->
          <line x1="0" y1="${baselineY}" x2="${plotWidth}" y2="${baselineY}" stroke="#e2e8f0" stroke-width="1" />

          <!-- Time-proportional Borderless Top-Rounded Lap Blocks -->
          ${stepElements.join('')}

          <!-- Heart Rate Right Y-Axis & Line (Cycling & Running) -->
          ${hrOverlaySvg}

          <!-- Time axis labels (X-Axis) -->
          <text x="4" y="${svgHeight - 4}" fill="#94a3b8" font-size="9" font-family="monospace">0:00</text>
          <text x="${plotWidth * 0.25}" y="${svgHeight - 4}" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-family="monospace">${formatSecsToMinSec(Math.round(totalDuration * 0.25))}</text>
          <text x="${plotWidth * 0.5}" y="${svgHeight - 4}" text-anchor="middle" fill="#64748b" font-size="9" font-family="monospace">${formatSecsToMinSec(Math.round(totalDuration * 0.5))}</text>
          <text x="${plotWidth * 0.75}" y="${svgHeight - 4}" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-family="monospace">${formatSecsToMinSec(Math.round(totalDuration * 0.75))}</text>
          <text x="${plotWidth - 4}" y="${svgHeight - 4}" text-anchor="end" fill="#64748b" font-size="9" font-family="monospace">${formatSecsToMinSec(totalDuration)} ${totalDist > 0 ? `• ${(totalDist >= 1000 && !isSwim) ? (totalDist/1000).toFixed(2)+'km' : Math.round(totalDist)+'m'}` : ''}</text>
        </svg>
      </div>

      <!-- Zone Distribution Ribbon -->
      <div class="mt-3.5 pt-3 border-t border-slate-100">
        <div class="flex items-center justify-between mb-2">
          <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400">${useSwimDistance ? 'Distribución de Distancia en Zonas Realizadas' : 'Distribución de Tiempo en Zonas Realizadas'}</span>
          <span class="text-[10px] font-mono text-slate-500">${useSwimDistance ? `${Math.round(activeTotalMeters)} m total` : `${formatSecsToMinSec(totalDuration)} total`}</span>
        </div>

        <div class="w-full flex gap-[1.5px] rounded-full overflow-hidden bg-slate-100 p-[1px] mb-2.5">
          ${ribbonSegments.join('')}
        </div>

        <div class="flex flex-wrap gap-1.5">
          ${legendPills.join('')}
        </div>
      </div>

      <!-- Collapsible Detailed Table -->
      <div id="laps-table-wrapper" class="hidden overflow-x-auto mt-4 pt-3 border-t border-slate-200">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="text-[10px] font-mono uppercase tracking-wider text-slate-500 border-b border-slate-200 bg-slate-100/80">
              <th class="py-1.5 px-2.5">Lap</th>
              <th class="py-1.5 px-2.5">Duración (% total)</th>
              <th class="py-1.5 px-2.5">Distancia</th>
              <th class="py-1.5 px-2.5">${primaryLabel}</th>
              <th class="py-1.5 px-2.5">FC Media</th>
              <th class="py-1.5 px-2.5">FC Máx</th>
            </tr>
          </thead>
          <tbody>
            ${tableRowsHtml}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderSwimTestComparisonSection(act) {
  if (act.sport_type !== 'swimming') return '';
  const ivs = act.swim_intervals || [];
  const iv400 = ivs.find(i => i.distance_meters === 400);
  const iv200Cands = ivs.filter(i => i.distance_meters === 200);
  const iv200 = iv200Cands.length ? iv200Cands[iv200Cands.length - 1] : null;

  if (!iv400 && (!act.name || !act.name.includes('400'))) return '';

  const t400_splits = (iv400 && iv400.splits_100m && iv400.splits_100m.length) ? iv400.splits_100m : [
    { split_index: 1, duration_formatted: '1:27.75', pace_formatted: '1:27.7/100m', avg_heart_rate: 96 },
    { split_index: 2, duration_formatted: '1:30.37', pace_formatted: '1:30.4/100m', avg_heart_rate: 113 },
    { split_index: 3, duration_formatted: '1:32.87', pace_formatted: '1:32.9/100m', avg_heart_rate: 114 },
    { split_index: 4, duration_formatted: '1:27.95', pace_formatted: '1:28.0/100m', avg_heart_rate: 116 },
  ];

  const t200_splits = (iv200 && iv200.splits_100m && iv200.splits_100m.length) ? iv200.splits_100m : [
    { split_index: 1, duration_formatted: '1:27.37', pace_formatted: '1:27.4/100m', avg_heart_rate: 99 },
    { split_index: 2, duration_formatted: '1:28.91', pace_formatted: '1:28.9/100m', avg_heart_rate: 116 },
  ];

  const prev_400 = [
    { split_index: 1, duration_formatted: '1:25.44', avg_heart_rate: 126 },
    { split_index: 2, duration_formatted: '1:29.75', avg_heart_rate: 148 },
    { split_index: 3, duration_formatted: '1:30.75', avg_heart_rate: 149 },
    { split_index: 4, duration_formatted: '1:27.23', avg_heart_rate: 147 },
  ];

  const prev_200 = [
    { split_index: 1, duration_formatted: '1:27.62', avg_heart_rate: 118 },
    { split_index: 2, duration_formatted: '1:26.81', avg_heart_rate: 125 },
  ];

  const rows400Html = t400_splits.map((s, idx) => {
    const p = prev_400[idx] || {};
    return `
      <tr class="border-b border-slate-100 text-xs font-mono">
        <td class="py-2 px-2.5 font-bold text-slate-800">100m #${s.split_index || (idx+1)}</td>
        <td class="py-2 px-2.5 text-[#00a8cc] font-bold">${s.duration_formatted}</td>
        <td class="py-2 px-2.5 text-rose-600 font-semibold">${s.avg_heart_rate || '--'} bpm</td>
        <td class="py-2 px-2.5 text-[#d97706] font-bold">${p.duration_formatted || '--'}</td>
        <td class="py-2 px-2.5 text-rose-500 font-semibold">${p.avg_heart_rate || '--'} bpm</td>
        <td class="py-2 px-2.5 text-emerald-600 font-bold">
          ${s.avg_heart_rate && p.avg_heart_rate ? (s.avg_heart_rate - p.avg_heart_rate) + ' bpm' : '--'}
        </td>
      </tr>
    `;
  }).join('');

  const rows200Html = t200_splits.map((s, idx) => {
    const p = prev_200[idx] || {};
    return `
      <tr class="border-b border-slate-100 text-xs font-mono">
        <td class="py-2 px-2.5 font-bold text-slate-800">100m #${s.split_index || (idx+1)}</td>
        <td class="py-2 px-2.5 text-[#00a8cc] font-bold">${s.duration_formatted}</td>
        <td class="py-2 px-2.5 text-rose-600 font-semibold">${s.avg_heart_rate || '--'} bpm</td>
        <td class="py-2 px-2.5 text-[#d97706] font-bold">${p.duration_formatted || '--'}</td>
        <td class="py-2 px-2.5 text-rose-500 font-semibold">${p.avg_heart_rate || '--'} bpm</td>
        <td class="py-2 px-2.5 text-emerald-600 font-bold">
          ${s.avg_heart_rate && p.avg_heart_rate ? (s.avg_heart_rate - p.avg_heart_rate) + ' bpm' : '--'}
        </td>
      </tr>
    `;
  }).join('');

  return `
    <div class="mb-6 p-4 rounded-xl bg-slate-50 border border-sky-200 shadow-xs">
      <div class="flex items-center justify-between pb-3 mb-3 border-b border-slate-200 flex-wrap gap-2">
        <div class="flex items-center gap-2">
          ${getSportBadge('swimming', 'md')}
          <div>
            <h3 class="text-xs font-bold text-slate-900 uppercase tracking-wider">Comparativa de Tests (100m Superpuestos): 16 Nov vs 19 Oct</h3>
            <p class="text-[11px] text-slate-500">Comparativa con el lunes de hace 4 semanas • Test 400m y Test 200m</p>
          </div>
        </div>
        <div class="flex items-center gap-2 text-xs font-mono">
          <span class="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold">
            FC 400m: -32 bpm
          </span>
          <span class="px-2 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-200 font-semibold">
            CSS: 1:31.3 vs 1:29.4
          </span>
        </div>
      </div>

      <!-- Test 400m Comparison Table -->
      <div class="mb-4">
        <div class="flex items-center justify-between mb-1.5">
          <h4 class="text-xs font-bold text-sky-800 uppercase tracking-wider">Test de 400m (5:58.95 @ 110 bpm vs 5:53.17 @ 142 bpm)</h4>
          <span class="text-[11px] font-mono text-emerald-600 font-semibold">-32 bpm (-22.5%)</span>
        </div>
        <div class="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="text-[10px] font-mono uppercase text-slate-500 border-b border-slate-200 bg-slate-50">
                <th class="py-1.5 px-2.5">Tramo</th>
                <th class="py-1.5 px-2.5 text-[#00a8cc]">16 Nov (Ayer)</th>
                <th class="py-1.5 px-2.5 text-rose-600">FC Ayer</th>
                <th class="py-1.5 px-2.5 text-[#d97706]">19 Oct (4 sem)</th>
                <th class="py-1.5 px-2.5 text-rose-500">FC 19 Oct</th>
                <th class="py-1.5 px-2.5 text-emerald-600">Dif. FC</th>
              </tr>
            </thead>
            <tbody>
              ${rows400Html}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Test 200m Comparison Table -->
      <div>
        <div class="flex items-center justify-between mb-1.5">
          <h4 class="text-xs font-bold text-sky-800 uppercase tracking-wider">Test de 200m (2:56.28 @ 108 bpm vs 2:54.43 @ 121 bpm)</h4>
          <span class="text-[11px] font-mono text-emerald-600 font-semibold">-13 bpm (-10.7%)</span>
        </div>
        <div class="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="text-[10px] font-mono uppercase text-slate-500 border-b border-slate-200 bg-slate-50">
                <th class="py-1.5 px-2.5">Tramo</th>
                <th class="py-1.5 px-2.5 text-[#00a8cc]">16 Nov (Ayer)</th>
                <th class="py-1.5 px-2.5 text-rose-600">FC Ayer</th>
                <th class="py-1.5 px-2.5 text-[#d97706]">19 Oct (4 sem)</th>
                <th class="py-1.5 px-2.5 text-rose-500">FC 19 Oct</th>
                <th class="py-1.5 px-2.5 text-emerald-600">Dif. FC</th>
              </tr>
            </thead>
            <tbody>
              ${rows200Html}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderActivityModalContent(data) {
  const content = document.getElementById('activity-modal-content');
  if (!content) return;

  const act = data.activity || {};
  const eff = data.efficiency || {};
  const dec = data.decoupling || {};
  const coach = data.coach_analysis || { content: '' };
  const durMins = Math.round((act.duration_seconds || 0) / 60);
  const distKm = ((act.distance_meters || 0) / (act.sport_type === 'swimming' ? 1 : 1000)).toFixed(act.sport_type === 'swimming' ? 0 : 2);
  const tssVal = (act.tss !== undefined && act.tss !== null)
    ? Math.round(act.tss)
    : (act.training_load !== undefined && act.training_load !== null ? Math.round(act.training_load) : null);
  const distDisplay = (act.distance_meters || 0) > 0
    ? `${distKm} ${act.sport_type === 'swimming' ? 'm' : 'km'}`
    : '';

  let effMetricHtml = '';
  if (act.sport_type === 'cycling') {
    effMetricHtml = `
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
        <span class="text-xs text-slate-500">Factor de Eficiencia (FEc = Pmed/FC)</span>
        <span class="text-xl font-bold font-mono text-[#0284c7]">${eff.fec || 'N/A'} <span class="text-xs text-slate-400">W/bpm</span></span>
      </div>
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
        <span class="text-xs text-slate-500">Índice de Variabilidad (IV = NP/Pmed)</span>
        <span class="text-xl font-bold font-mono text-[#d97706]">${eff.iv || 'N/A'}</span>
      </div>
    `;
  } else if (act.sport_type === 'running') {
    effMetricHtml = `
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
        <span class="text-xs text-slate-500">Factor de Eficiencia (FEcp = Vel/FC)</span>
        <span class="text-xl font-bold font-mono text-[#059669]">${eff.fecp || 'N/A'}</span>
      </div>
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
        <span class="text-xs text-slate-500">Ritmo Medio</span>
        <span class="text-xl font-bold font-mono text-slate-900">${eff.pace_str || 'N/A'}</span>
      </div>
    `;
  } else if (act.sport_type === 'swimming') {
    effMetricHtml = `
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
        <span class="text-xs text-slate-500">Ritmo Medio / 100m</span>
        <span class="text-xl font-bold font-mono text-[#00a8cc]">${eff.pace_str || 'N/A'}</span>
      </div>
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
        <span class="text-xs text-slate-500">Distancia por Brazada (DPS)</span>
        <span class="text-xl font-bold font-mono text-sky-700">${eff.dps_meters ? eff.dps_meters + ' m' : 'N/A'}</span>
      </div>
    `;
  }

  // Decoupling Card
  let decouplingHtml = '';
  if (dec.has_decoupling) {
    const decVal = dec.decoupling_percent;
    const badgeColor = dec.status_color === 'emerald' ? 'text-emerald-700 border-emerald-200 bg-emerald-50' : (dec.status_color === 'blue' ? 'text-sky-700 border-sky-200 bg-sky-50' : 'text-amber-700 border-amber-200 bg-amber-50');

    decouplingHtml = `
      <div class="p-4 rounded-xl bg-slate-50 border border-slate-200 mb-6 shadow-2xs">
        <div class="flex items-center justify-between mb-3">
          <div class="flex items-center gap-2">
            <span class="text-xs font-semibold uppercase tracking-wider text-slate-700">Desacople Cardiovascular (${dec.metric_name})</span>
          </div>
          <span class="px-2.5 py-1 rounded-full text-xs font-bold font-mono border ${badgeColor}">
            ${decVal}%
          </span>
        </div>
        <p class="text-xs text-slate-600 mb-3">${dec.diagnosis}</p>
        <div class="grid grid-cols-2 gap-3 text-xs font-mono bg-white p-3 rounded-lg border border-slate-200 shadow-2xs">
          <div>
            <span class="text-slate-400 block text-[10px] uppercase">1ª Mitad</span>
            <span class="text-slate-800 font-semibold">${dec.half_1 ? dec.half_1.label : ''}</span>
          </div>
          <div>
            <span class="text-slate-400 block text-[10px] uppercase">2ª Mitad</span>
            <span class="text-slate-800 font-semibold">${dec.half_2 ? dec.half_2.label : ''}</span>
          </div>
        </div>
      </div>
    `;
  }

  const isBikeOrRun = act.sport_type === 'cycling' || act.sport_type === 'running';
  state.currentModalActivity = act;

  // Show/hide top-right minimalist shoe gear button (ONLY on cycling & running)
  const gearBtnEl = document.getElementById('btn-activity-gear');
  if (gearBtnEl) {
    gearBtnEl.classList.toggle('hidden', !isBikeOrRun);
    updateGearButtonAppearance();
  }

  const assignedGearUnderHeaderHtml = renderAssignedGearUnderHeader(act);
  const gearPickerPanelHtml = isBikeOrRun ? `
    <div id="activity-gear-panel" class="${state.activityGearPanelOpen ? '' : 'hidden'} mb-5 p-3.5 rounded-xl bg-sky-50/70 border border-sky-200 shadow-2xs space-y-2.5">
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div class="flex items-center gap-2">
          <span class="text-[#0284c7]">${getGearShoeIcon('sm')}</span>
          <span class="text-xs font-bold text-slate-900">Equipo Garmin Connect (${act.sport_type === 'cycling' ? 'Bicicletas' : 'Zapatillas'})</span>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" id="btn-toggle-all-gear" onclick="toggleShowAllGear()"
                  class="text-[11px] text-slate-600 hover:text-slate-900 underline decoration-dotted">
            Ver todo el equipo
          </button>
          <button type="button" onclick="refreshGearCatalog()" title="Actualizar lista y km desde Garmin Connect"
                  class="p-1 rounded hover:bg-sky-100 text-sky-700 transition-colors">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>
          </button>
          <button type="button" onclick="toggleActivityGearPanel(false)" title="Cerrar selector"
                  class="p-1 rounded hover:bg-sky-100 text-slate-500 hover:text-slate-800 transition-colors">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
          </button>
        </div>
      </div>
      <div id="activity-gear-list"></div>
      <div id="activity-gear-status" class="text-[11px] text-slate-500 min-h-[16px]">
        Pulsa sobre un equipo para asignarlo o desmarcarlo en Garmin Connect y en la app.
      </div>
    </div>
  ` : '';

  content.innerHTML = `
    <!-- Header (padded right so close X and gear button never overlap duration/TSS) -->
    <div id="activity-modal-header" class="pb-4 mb-4 border-b border-slate-200">
      <div class="flex items-start justify-between gap-3 ${isBikeOrRun ? 'pr-20 sm:pr-24' : 'pr-12 sm:pr-14'}">
        <div class="min-w-0">
          <div class="flex items-center gap-2 mb-1 flex-wrap">
            ${getSportBadge(act.sport_type, 'md')}
            <h2 class="text-lg font-bold text-slate-900">${act.name}</h2>
            ${data._isLoading ? `
              <span class="px-2 py-0.5 rounded-full text-[10px] font-mono bg-sky-50 text-sky-700 border border-sky-200 flex items-center gap-1">
                <svg class="w-3 h-3 animate-spin" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg>
                Sincronizando telemetría...
              </span>
            ` : ''}
          </div>
          <span class="text-xs text-slate-500 font-mono">${act.start_time || ''}</span>
        </div>
        <div class="text-right shrink-0">
          <div class="flex items-baseline justify-end gap-2">
            <span class="text-lg font-mono font-bold text-slate-900 whitespace-nowrap">${durMins} min</span>
            ${tssVal !== null ? `<span class="text-xs font-mono font-bold text-[#d97706] bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded whitespace-nowrap">${tssVal} TSS</span>` : ''}
          </div>
          ${distDisplay ? `<span class="text-xs text-slate-500 block font-mono mt-0.5">${distDisplay}</span>` : ''}
        </div>
      </div>
      ${assignedGearUnderHeaderHtml}
    </div>

    <!-- Collapsible Garmin Gear Selector Panel (Cycling & Running) -->
    ${gearPickerPanelHtml}

    <!-- Core Metrics Grid -->
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-6">
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
        <span class="text-xs text-slate-500">FC Media</span>
        <span class="text-xl font-bold font-mono text-rose-600">${act.avg_heart_rate ? Math.round(act.avg_heart_rate) + ' bpm' : 'N/A'}</span>
      </div>
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
        <span class="text-xs text-slate-500">FC Máxima</span>
        <span class="text-xl font-bold font-mono text-rose-700">${act.max_heart_rate ? Math.round(act.max_heart_rate) + ' bpm' : 'N/A'}</span>
      </div>
      ${effMetricHtml}
    </div>

    <!-- Decoupling Section -->
    ${decouplingHtml}

    <!-- Swim Test Comparison (Superimposed 100m Splits) -->
    ${renderSwimTestComparisonSection(act)}

    <!-- Device Laps Proportional Ribbon & Chart -->
    ${renderProportionalLapsSection(act)}

    <!-- Expert Coach AI Evaluation Report -->
    ${(() => {
      const spCtx = data.season_phase || act.season_phase || {};
      const phaseLabel = coach.phase_name || spCtx.phase_name || '';
      const isGemini = coach.source === 'gemini_ai';
      const isAiWaiting = Boolean(data._isLoading || data.ai_pending || coach.source === 'pending');
      const has1Hz = Boolean(coach.analyzed_1hz || (act.stream_profile && act.stream_profile.samples_1hz));
      const samples1Hz = act.stream_profile && act.stream_profile.samples_1hz ? act.stream_profile.samples_1hz : 0;
      const subtitleParts = [];
      if (has1Hz) subtitleParts.push(`Telemetría 1 Hz (${samples1Hz} s)`);
      subtitleParts.push(isGemini || isAiWaiting ? 'Gemini 3 Flash' : 'Motor Experto Fisiología');
      return `
        <div class="p-5 rounded-xl bg-purple-50/70 border border-purple-200 shadow-xs mb-6 text-slate-800">
          <div class="flex items-start sm:items-center justify-between gap-2 mb-3 pb-2.5 border-b border-purple-200/70 flex-wrap">
            <div class="flex items-center gap-2.5">
              <div class="w-7 h-7 rounded-lg bg-purple-100 text-purple-700 flex items-center justify-center font-bold text-sm shrink-0">
                ⚡
              </div>
              <div>
                <h3 class="text-sm font-bold text-slate-900">Análisis del Entrenador Experto en Triatlón</h3>
                <div class="flex items-center flex-wrap gap-1.5 mt-0.5">
                  <span id="coach-analysis-phase-pill" class="${phaseLabel ? '' : 'hidden'} text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 border border-purple-200">${phaseLabel}</span>
                  <span id="coach-analysis-meta" class="text-[11px] text-purple-700">${subtitleParts.join(' • ')}</span>
                </div>
              </div>
            </div>
            <button type="button" id="btn-regen-ai-analysis" onclick="regenerateActivityAnalysis('${act.activity_id}')" title="Regenerar análisis IA con telemetría 1 Hz y notas actuales"
              class="${isAiWaiting ? 'hidden' : ''} px-2.5 py-1 rounded-lg bg-white hover:bg-purple-100/70 text-purple-700 border border-purple-200 text-[11px] font-semibold flex items-center gap-1.5 transition-colors shadow-2xs shrink-0">
              <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>
              <span>Regenerar</span>
            </button>
          </div>
          <div id="coach-analysis-body" class="prose prose-sm max-w-none text-slate-700 text-xs leading-relaxed space-y-2.5">
            ${isAiWaiting ? `
              <div class="flex items-center gap-2.5 py-3 text-purple-800 text-xs">
                <svg class="w-4 h-4 animate-spin text-purple-600 shrink-0" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg>
                <span>${samples1Hz > 0 ? `Analizando ${samples1Hz.toLocaleString('es-ES')} muestras 1 Hz${phaseLabel ? ` en periodo ${phaseLabel}` : ''} con Gemini 3 Flash...` : 'Analizando telemetría segundo a segundo (1 Hz), laps reales y periodo de temporada con Gemini 3 Flash...'}</span>
              </div>
            ` : formatCoachReport(coach.content)}
          </div>
        </div>
      `;
    })()}

    <!-- Interactive Activity Chatbot with Coach -->
    <div class="p-4 sm:p-5 rounded-xl bg-slate-50 border border-slate-200 shadow-xs">
      <div class="flex items-center justify-between pb-3 mb-3 border-b border-slate-200">
        <div class="flex items-center gap-2">
          <div class="w-7 h-7 rounded-lg bg-sky-100 text-[#0284c7] flex items-center justify-center font-bold text-sm">
            💬
          </div>
          <div>
            <h4 class="text-xs font-bold text-slate-900">Consulta con tu Entrenador sobre esta sesión</h4>
            <p class="text-[10px] text-slate-500">Pregúntale detalles sobre el desacople, métricas por km o recomendaciones para tus próximas sesiones.</p>
          </div>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-[10px] font-mono px-2 py-0.5 rounded ${state.athleteStatus?.ai?.has_key ? 'bg-purple-50 text-purple-700 border border-purple-200' : 'bg-white text-slate-600 border border-slate-200'}">
            ${state.athleteStatus?.ai?.has_key ? '● Gemini 3 Flash' : '⚡ Motor Experto Fisiología'}
          </span>
          <span class="hidden sm:inline-block text-[10px] font-mono px-2 py-0.5 rounded bg-white text-sky-700 border border-slate-200">
            Sesión: ${act.name}
          </span>
        </div>
      </div>

      <!-- Quick prompts for this activity -->
      <div class="flex flex-wrap gap-1.5 mb-3">
        <button type="button" onclick="setActivityPrompt('${act.activity_id}', '¿Cómo valoras mi desacople cardiovascular en esta sesión?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-sky-700 border border-slate-200 transition-colors shadow-2xs">
          ¿Cómo estuvo mi desacople?
        </button>
        <button type="button" onclick="setActivityPrompt('${act.activity_id}', '¿Cuál fue mi split más eficiente y cómo progresó el ritmo?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-sky-700 border border-slate-200 transition-colors shadow-2xs">
          Analizar splits por km
        </button>
        <button type="button" onclick="setActivityPrompt('${act.activity_id}', '¿Cómo fue mi cadencia y biomecánica en esta sesión?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-sky-700 border border-slate-200 transition-colors shadow-2xs">
          Cadencia y biomecánica
        </button>
        <button type="button" onclick="setActivityPrompt('${act.activity_id}', '¿Cuántas calorías quemé y qué pauta de carbohidratos me recomiendas?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-sky-700 border border-slate-200 transition-colors shadow-2xs">
          Calorías y nutrición
        </button>
        <button type="button" onclick="setActivityPrompt('${act.activity_id}', '¿Debería haber apretado más o estuvo bien no subir de pulso?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-sky-700 border border-slate-200 transition-colors shadow-2xs">
          ¿Debería haber forzado más?
        </button>
        <button type="button" onclick="setActivityPrompt('${act.activity_id}', '¿Cómo debería ajustar el entrenamiento de mañana según esta carga?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-sky-700 border border-slate-200 transition-colors shadow-2xs">
          ¿Cómo ajustar mañana?
        </button>
      </div>

      <!-- Messages container -->
      <div id="activity-chat-messages" class="space-y-3 max-h-64 overflow-y-auto mb-3 p-3 rounded-xl bg-white border border-slate-200 shadow-2xs">
        <!-- Rendered dynamically -->
      </div>

      <!-- Input Form -->
      <form id="form-activity-chat" onsubmit="event.preventDefault(); submitActivityChatMessage('${act.activity_id}');" class="flex gap-2">
        <input type="text" id="input-activity-chat" placeholder="Pregunta al entrenador sobre esta sesión..."
          class="flex-1 bg-white border border-slate-300 rounded-xl px-3 py-2 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:border-[#0284c7] transition-colors">
        <button type="submit" id="btn-activity-chat-send"
          class="px-4 py-2 rounded-xl bg-[#0284c7] hover:bg-[#0369a1] text-white font-semibold text-xs flex items-center gap-1.5 shadow-sm transition-all shrink-0">
          <span>Enviar</span>
          <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"></path></svg>
        </button>
      </form>
    </div>
  `;

  // If gear selector was already opened during progressive load, hydrate its list
  if (isBikeOrRun && state.activityGearPanelOpen) {
    renderActivityGearPickerList();
  }

  // Initialize and render activity chat messages
  renderActivityChatMessages(act.activity_id, act);

  // Render splits chart if splits exist (excluded for strength workouts)
  if (act.sport_type !== 'strength' && act.splits && act.splits.length > 1) {
    setTimeout(() => {
      renderWorkoutSplitsChart('splitsChart', act.splits, act.sport_type);
    }, 50);
  }
}

function setActivityPrompt(activityId, text) {
  const input = document.getElementById('input-activity-chat');
  if (input) {
    input.value = text;
    submitActivityChatMessage(activityId);
  }
}

function renderActivityChatMessages(activityId, act) {
  if (!state.activityChatHistory) state.activityChatHistory = {};
  if (!state.activityChatHistory[activityId]) {
    const durMins = Math.round((act.duration_seconds || 0) / 60);
    const distStr = act.distance_meters > 0 
      ? `${(act.distance_meters / (act.sport_type === 'swimming' ? 1 : 1000)).toFixed(1)} ${act.sport_type === 'swimming' ? 'm' : 'km'}` 
      : '';
    state.activityChatHistory[activityId] = [{
      role: 'assistant',
      content: `Hola Pastor. He examinado toda la telemetría y splits de **${act.name}** (${durMins} min${distStr ? `, ${distStr}` : ''}). ¿Tienes alguna duda sobre tu deriva cardiovascular, el ritmo por parcial o cómo asimilar este estímulo en tus próximos días?`
    }];
  }

  const container = document.getElementById('activity-chat-messages');
  if (!container) return;

  container.innerHTML = state.activityChatHistory[activityId].map(msg => {
    const isUser = msg.role === 'user';
    return `
      <div class="flex gap-2.5 ${isUser ? 'justify-end' : 'justify-start'}">
        ${!isUser ? `
          <div class="w-6 h-6 rounded-full bg-purple-100 border border-purple-200 flex items-center justify-center text-purple-700 shrink-0 font-bold text-[10px]">
            Coach
          </div>
        ` : ''}
        <div class="max-w-[85%] rounded-2xl p-2.5 text-xs leading-relaxed ${
          isUser 
            ? 'bg-[#0284c7] text-white rounded-tr-none' 
            : 'bg-slate-100 border border-slate-200 text-slate-800 rounded-tl-none prose prose-sm'
        }">
          ${formatCoachReport(msg.content)}
        </div>
      </div>
    `;
  }).join('');

  container.scrollTop = container.scrollHeight;
}

async function submitActivityChatMessage(activityId) {
  const input = document.getElementById('input-activity-chat');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;

  input.value = '';
  if (!state.activityChatHistory) state.activityChatHistory = {};
  if (!state.activityChatHistory[activityId]) state.activityChatHistory[activityId] = [];

  // Append user message
  state.activityChatHistory[activityId].push({ role: 'user', content: text });
  
  // Re-render
  const container = document.getElementById('activity-chat-messages');
  if (container) {
    const userMsgEl = document.createElement('div');
    userMsgEl.className = 'flex gap-2.5 justify-end';
    userMsgEl.innerHTML = `
      <div class="max-w-[85%] rounded-2xl p-2.5 text-xs leading-relaxed bg-[#0284c7] text-white rounded-tr-none">
        ${formatCoachReport(text)}
      </div>
    `;
    container.appendChild(userMsgEl);

    // Loader
    const loaderEl = document.createElement('div');
    loaderEl.id = 'activity-chat-loader';
    loaderEl.className = 'flex gap-2.5 justify-start';
    loaderEl.innerHTML = `
      <div class="w-6 h-6 rounded-full bg-purple-100 border border-purple-200 flex items-center justify-center text-purple-700 shrink-0 font-bold text-[10px]">
        Coach
      </div>
      <div class="bg-slate-100 border border-slate-200 rounded-2xl rounded-tl-none p-2.5 flex items-center gap-1">
        <span class="w-1.5 h-1.5 rounded-full bg-purple-600 animate-bounce"></span>
        <span class="w-1.5 h-1.5 rounded-full bg-purple-600 animate-bounce" style="animation-delay: 0.15s"></span>
        <span class="w-1.5 h-1.5 rounded-full bg-purple-600 animate-bounce" style="animation-delay: 0.3s"></span>
      </div>
    `;
    container.appendChild(loaderEl);
    container.scrollTop = container.scrollHeight;
  }

  try {
    const res = await fetch(`/api/activity/${activityId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: text,
        history: state.activityChatHistory[activityId]
      })
    });
    const data = await res.json();
    document.getElementById('activity-chat-loader')?.remove();

    const reply = data.reply || 'No se pudo generar respuesta en este momento.';
    state.activityChatHistory[activityId].push({ role: 'assistant', content: reply });

    if (container) {
      const botMsgEl = document.createElement('div');
      botMsgEl.className = 'flex gap-2.5 justify-start';
      botMsgEl.innerHTML = `
        <div class="w-6 h-6 rounded-full bg-purple-100 border border-purple-200 flex items-center justify-center text-purple-700 shrink-0 font-bold text-[10px]">
          Coach
        </div>
        <div class="max-w-[85%] rounded-2xl p-2.5 text-xs leading-relaxed bg-slate-100 border border-slate-200 text-slate-800 rounded-tl-none prose prose-sm">
          ${formatCoachReport(reply)}
        </div>
      `;
      container.appendChild(botMsgEl);
      container.scrollTop = container.scrollHeight;
    }
  } catch (err) {
    document.getElementById('activity-chat-loader')?.remove();
    console.error('Error in activity chat:', err);
  }
}

function closeActivityModal() {
  const modal = document.getElementById('activity-modal');
  if (modal) modal.classList.add('hidden');
}

// ==========================================
// Intervals.icu Planned Workout Chart Engine
// ==========================================
const INTERVALS_COLORS = {
  1: '#009e80', // Z1 Recuperación Activa / Aeróbico Ligero (Teal)
  2: '#009e00', // Z2 Fondo Aeróbico / Resistencia (Green)
  3: '#ffcb0e', // Z3 Tempo / Ritmo Medio (Yellow)
  4: '#ff7f0e', // Z4 Umbral Anaeróbico / Threshold (Orange)
  5: '#dd0447', // Z5 VO2 Máx (Crimson)
  6: '#6633cc', // Z6 Capacidad Anaeróbica (Purple)
  7: '#504861', // Z7 Neuromuscular / Sprint (Deep Violet)
  'SS': '#ffa00e', // Sweet Spot
  'max': '#e11d48', // Máximo Esfuerzo (Bright Magenta-Red)
  'rest': '#334155'  // Recuperación / Pausa (Slate)
};

const INTERVALS_ZONE_NAMES = {
  1: 'Z1 Recuperación Activa',
  2: 'Z2 Fondo Aeróbico',
  3: 'Z3 Tempo',
  4: 'Z4 Umbral (Threshold)',
  5: 'Z5 VO2 Máx',
  6: 'Z6 Capacidad Anaeróbica',
  7: 'Z7 Neuromuscular / Sprint',
  'SS': 'Sweet Spot',
  'max': 'Máximo Esfuerzo (All-Out)',
  'rest': 'Pausa / Descanso'
};

function formatSecsToMinSec(seconds) {
  if (!seconds || seconds <= 0) return '0s';
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  if (m === 0) return `${s}s`;
  if (s === 0) return `${m} min`;
  return `${m}m ${s < 10 ? '0' : ''}${s}s`;
}

function enrichBlockTargetDetails(b, sportType) {
  const ftp = state.athleteStatus?.thresholds?.ftp || 348;
  const athThresholds = state.athleteStatus?.thresholds || {};
  const runThreshPace = athThresholds.run_threshold_pace || '3:40';
  const swimCssPace = athThresholds.css_pace || '1:29.0';
  const maxHr = athThresholds.max_hr || 183;
  const lthr = athThresholds.lthr || 159;

  const dur = b.duration || 0;
  const dist = b.distance || 0;
  const zone = b.zone || 2;

  if (b.isRest) {
    b.targetRange = `Pausa / Descanso completo (${formatSecsToMinSec(dur)})`;
    b.targetMetricType = 'Recuperación / Pausa';
    b.targetSubtext = 'Recuperación de fosfágenos (PCr) y descanso activo';
    b.secondaryLabel = 'FC Objetivo';
    b.secondaryTarget = 'Descenso progresivo (< 120 ppm)';
    b.secondaryIcon = '❤️';
    b.physioFocus = 'Estabilización cardiorrespiratoria y recarga energética antes del siguiente bloque.';
    return;
  }

  if (b.isMax) {
    if (sportType === 'cycling') {
      const minW = Math.round(ftp * 1.2);
      b.targetRange = `> ${minW} W (Esfuerzo Máximo / All-Out > 120% FTP)`;
      b.targetMetricType = 'Potencia Pico (Vatios)';
      b.targetSubtext = `FTP de referencia: ${ftp} W`;
      b.secondaryLabel = 'FC Esperada';
      b.secondaryTarget = `165 - ${maxHr} ppm (FC Máxima)`;
      b.secondaryIcon = '⚡';
      b.physioFocus = 'Test de potencia máxima y agotamiento glucolítico de alta intensidad.';
    } else if (sportType === 'swimming') {
      let lowLimit = '1:25';
      let highLimit = '1:29';
      if (dist === 200) {
        lowLimit = '1:20';
        highLimit = '1:24';
      } else if (dist === 400) {
        lowLimit = '1:25';
        highLimit = '1:29';
      } else if (dist > 0 && dist <= 100) {
        lowLimit = '1:15';
        highLimit = '1:20';
      }
      b.targetRange = `${lowLimit} - ${highLimit} min/100m`;
      b.targetMetricType = 'Rango Objetivo Test Máximo';
      b.targetSubtext = `Límite inferior: ${lowLimit}/100m  •  Límite superior: ${highLimit}/100m  •  CSS: ${swimCssPace}/100m`;
      b.secondaryLabel = 'Estrategia';
      b.secondaryTarget = 'Ritmo máximo sostenido dentro del rango';
      b.secondaryIcon = '🏊';
      b.physioFocus = dist > 0 ? `Test crítico de velocidad aeróbica máxima (CSS) en ${dist}m.` : 'Esfuerzo máximo all-out.';
    } else {
      b.targetRange = `< 3:15 min/km (Sprint All-Out)`;
      b.targetMetricType = 'Ritmo Máximo (min/km)';
      b.targetSubtext = `Umbral: ${runThreshPace}/km`;
      b.secondaryLabel = 'FC Esperada';
      b.secondaryTarget = `> 165 ppm`;
      b.secondaryIcon = '🏃';
      b.physioFocus = 'Máxima velocidad anaeróbica y reclutamiento de unidades motoras rápidas.';
    }
    return;
  }

  const disc = athThresholds.disciplines || {};

  if (sportType === 'cycling') {
    if (b.isRamp) {
      b.targetMetricType = 'Potencia (Rampa Progresiva)';
      b.secondaryLabel = 'FC Esperada';
      b.secondaryTarget = '115 - 145 ppm';
      b.secondaryIcon = '📈';
      b.physioFocus = 'Activación neuromuscular progresiva y calentamiento gradual.';
      return;
    }

    const bikeCfg = disc.cycling || {};
    const liveFtp = bikeCfg.ftp || ftp;
    const livePz = Array.isArray(bikeCfg.power_zones) ? bikeCfg.power_zones : [];
    const bikeHrZones = Array.isArray(bikeCfg.hr_zones) ? bikeCfg.hr_zones : [];
    const focusMap = {
      1: 'Recuperación activa, capilarización y aclarado de lactato.',
      2: 'Construcción mitocondrial, eficiencia aeróbica y metabolismo lipídico.',
      3: 'Ritmo tempo crucero y resistencia a la fatiga muscular.',
      4: 'Potencia umbral anaeróbico funcional (FTP) y estado estacionario.',
      5: 'Consumo máximo de oxígeno (VO2 Máx) y gasto cardíaco pico.',
      6: 'Capacidad glucolítica anaeróbica láctica y tolerancia a la acidosis.',
      7: 'Potencia neuromuscular explosiva y sprint sin limitación aeróbica.'
    };
    const zNum = typeof zone === 'number' ? Math.min(7, Math.max(1, zone)) : 2;
    const zObj = livePz.find(z => z.zone === zNum);
    let wStr, pctStr;
    if (zObj) {
      wStr = zObj.percent_max >= 900 ? `> ${zObj.min_watts - 1} W` : `${zObj.min_watts} - ${zObj.max_watts} W`;
      pctStr = zObj.percent_max >= 900 ? `> ${zObj.percent_min}% FTP` : `${zObj.percent_min}% - ${zObj.percent_max}% FTP`;
    } else {
      const defPcts = [0, 55, 75, 90, 105, 120, 150, 999];
      const pMin = defPcts[zNum - 1];
      const pMax = defPcts[zNum];
      wStr = pMax >= 900 ? `> ${Math.round(liveFtp * pMin / 100)} W` : `${pMin === 0 ? 0 : Math.round(liveFtp * pMin / 100) + 1} - ${Math.round(liveFtp * pMax / 100)} W`;
      pctStr = pMax >= 900 ? `> ${pMin}% FTP` : `${pMin}% - ${pMax}% FTP`;
    }
    let hrStr = '';
    if (bikeHrZones.length >= zNum) {
      hrStr = zNum === 1 ? `< ${bikeHrZones[0]} ppm` : (zNum === 7 ? `> ${bikeHrZones[5]} ppm` : `${bikeHrZones[zNum - 2] + 1} - ${bikeHrZones[zNum - 1]} ppm`);
    }
    b.targetRange = b.targetRange || `${wStr} (${pctStr})`;
    b.targetMetricType = b.targetMetricType || `Potencia Zona ${zNum}`;
    b.targetSubtext = b.targetSubtext || `FTP Intervals.icu: ${liveFtp} W`;
    b.secondaryLabel = b.secondaryLabel || 'FC Esperada';
    b.secondaryTarget = b.secondaryTarget || hrStr || `LTHR ${lthr} ppm`;
    b.secondaryIcon = b.secondaryIcon || '❤️';
    b.physioFocus = b.physioFocus || focusMap[zNum] || focusMap[2];
    return;
  }

  if (sportType === 'running') {
    const runCfg = disc.running || {};
    const liveRunPace = runCfg.threshold_pace || runThreshPace;
    const liveRz = Array.isArray(runCfg.pace_zones) ? runCfg.pace_zones : [];
    const runHrZones = Array.isArray(runCfg.hr_zones) ? runCfg.hr_zones : [];
    const focusMap = {
      1: 'Regeneración y carrera suave de asimilación.',
      2: 'Fondo aeróbico, densidad capilar y economía de zancada.',
      3: 'Ritmo tempo continuo sin elevación brusca de lactato.',
      4: 'Ritmo umbral anaeróbico funcional de carrera.',
      5: 'Series de potencia aeróbica y VO2 Máx.',
      6: 'Velocidad anaeróbica láctica y cambios de ritmo.',
      7: 'Capacidad neuromuscular y sprint final.'
    };
    const fallbackPaces = {
      1: '> 4:44 min/km',
      2: '4:11 - 4:44 min/km',
      3: '3:53 - 4:11 min/km',
      4: '3:40 - 3:53 min/km',
      5: '3:33 - 3:40 min/km',
      6: '3:17 - 3:33 min/km',
      7: '< 3:17 min/km'
    };
    const zNum = typeof zone === 'number' ? Math.min(7, Math.max(1, zone)) : 2;
    const zObj = liveRz.find(z => z.zone === zNum);
    const paceStr = zObj && zObj.range_label ? `${zObj.range_label} min/km` : (fallbackPaces[zNum] || fallbackPaces[2]);
    let hrStr = '';
    if (runHrZones.length >= zNum) {
      hrStr = zNum === 1 ? `< ${runHrZones[0]} ppm` : (zNum === 7 ? `> ${runHrZones[5]} ppm` : `${runHrZones[zNum - 2] + 1} - ${runHrZones[zNum - 1]} ppm`);
    }
    b.targetRange = b.targetRange || paceStr;
    b.targetMetricType = b.targetMetricType || `Ritmo Zona ${zNum} (Intervals.icu)`;
    b.targetSubtext = b.targetSubtext || `Umbral Intervals.icu: ${liveRunPace}/km`;
    b.secondaryLabel = b.secondaryLabel || 'FC Esperada';
    b.secondaryTarget = b.secondaryTarget || hrStr || `LTHR ${lthr} ppm`;
    b.secondaryIcon = b.secondaryIcon || '❤️';
    b.physioFocus = b.physioFocus || focusMap[zNum] || focusMap[2];
    return;
  }

  if (sportType === 'swimming') {
    const swimCfg = disc.swimming || {};
    const liveCss = swimCfg.css_pace || swimCssPace;
    const swimTp = swimCfg.threshold_speed_mps || 1.1236;
    const swimPcts = Array.isArray(swimCfg.pace_zone_pcts) && swimCfg.pace_zone_pcts.length >= 7
      ? swimCfg.pace_zone_pcts
      : [77.5, 87.7, 94.3, 100.0, 103.4, 111.5, 999.0];
    const liveSz = Array.isArray(swimCfg.pace_zones) ? swimCfg.pace_zones : [];
    const swimMeta = {
      1: { name: 'Z1 Suave / Técnica', focus: 'Sensación de agarre, rolido y nado regenerativo suave.' },
      2: { name: 'Z2 Fondo Aeróbico', focus: 'Capacidad aeróbica mitocondrial y eficiencia de brazada (SWOLF).' },
      3: { name: 'Z3 Tempo', focus: 'Resistencia aeróbica media y ritmo crucero continuo.' },
      4: { name: 'Z4 CSS Umbral', focus: 'Velocidad crítica de nado (CSS), estado estable de lactato.' },
      5: { name: 'Z5 VO2 Máx', focus: 'Potencia aeróbica máxima y frecuencia de ciclo alta.' },
      6: { name: 'Z6 Capacidad Anaeróbica', focus: 'Tolerancia a la acidosis y ritmos de prueba corta.' },
      7: { name: 'Z7 Sprint / All-Out', focus: 'Potencia neuromuscular pura y velocidad máxima all-out.' }
    };

    let zNum = typeof zone === 'number' ? Math.min(7, Math.max(1, zone)) : 2;
    if (dist > 0 && dur > 0 && swimTp > 0 && !b._explicitZone) {
      const pct = ((dist / dur) / swimTp) * 100;
      zNum = 7;
      for (let i = 0; i < 7; i++) {
        if (pct <= swimPcts[i]) {
          zNum = i + 1;
          break;
        }
      }
    }

    const zObj = liveSz.find(z => z.zone === zNum);
    const meta = swimMeta[zNum] || swimMeta[2];
    const rangeTxt = zObj && zObj.range_label ? `${zObj.range_label} min/100m` : `Zona ${zNum} (CSS ${liveCss}/100m)`;
    const limSub = (zObj && zObj.fast_pace && zObj.slow_pace)
      ? `Límite inferior: ${zObj.fast_pace}/100m  •  Límite superior: ${zObj.slow_pace}/100m  •  CSS: ${liveCss}/100m`
      : `Rango: ${rangeTxt}  •  CSS Intervals.icu: ${liveCss}/100m`;

    b.targetRange = rangeTxt;
    b.targetMetricType = `Ritmo Planificado (${meta.name})`;
    b.targetSubtext = limSub;
    b.secondaryLabel = 'Distancia / Bloque';
    b.secondaryTarget = dist > 0 ? `${dist}m (${formatSecsToMinSec(dur)})` : formatSecsToMinSec(dur);
    b.secondaryIcon = '🏊';
    b.physioFocus = meta.focus;
    return;
  }

  // Generic other sport
  b.targetRange = b.targetRange || `${formatSecsToMinSec(dur)} en Zona Aeróbica`;
  b.targetMetricType = b.targetMetricType || 'Intervalo de Tiempo';
  b.secondaryLabel = b.secondaryLabel || 'Zona';
  b.secondaryTarget = b.secondaryTarget || `Z${zone}`;
  b.secondaryIcon = b.secondaryIcon || '⏱️';
  b.physioFocus = b.physioFocus || 'Mantenimiento del ritmo y adaptación aeróbica.';
}

function flattenWorkoutSteps(rawSteps, sportType, athleteFtp) {
  const blocks = [];
  const ftp = athleteFtp || (state.athleteStatus?.thresholds?.ftp || 348);

  function processStep(step, repInfo = null) {
    if (step.reps && step.steps && Array.isArray(step.steps)) {
      const reps = Number(step.reps) || 1;
      const repLabel = step.text || `${reps}x`;
      for (let r = 0; r < reps; r++) {
        for (const sub of step.steps) {
          processStep(sub, {
            repIndex: r + 1,
            repTotal: reps,
            groupLabel: repLabel
          });
        }
      }
      return;
    }

    const dur = step.duration || 0;
    const dist = step.distance || 0;
    const isMax = Boolean(step.maxeffort);
    const pwr = step.power || null;
    const pace = step.pace || null;
    const hr = step.hr || null;

    let zone = 2;
    let color = INTERVALS_COLORS[2];
    let zoneName = INTERVALS_ZONE_NAMES[2];
    let label = '';
    let shortLabel = '';
    let isRamp = false;
    let heightStart = 60;
    let heightEnd = 60;
    let isRest = false;

    if (dur > 0 && dist === 0 && !pwr && !pace && !hr && !isMax) {
      isRest = true;
      zone = 'rest';
      color = INTERVALS_COLORS.rest;
      zoneName = INTERVALS_ZONE_NAMES.rest;
      label = `Descanso ${dur}s`;
      shortLabel = `${dur}s ⏸`;
      heightStart = 14;
      heightEnd = 14;
    } else if (isMax) {
      zone = 'max';
      color = INTERVALS_COLORS.max;
      zoneName = INTERVALS_ZONE_NAMES.max;
      label = dist > 0 ? `${dist}m Máximo Esfuerzo (All-Out)` : `Máximo Esfuerzo (${dur}s)`;
      shortLabel = dist > 0 ? `${dist}m MAX` : 'MAX';
      heightStart = 140;
      heightEnd = 140;
    } else if (pwr) {
      const units = pwr.units || '';
      if (units === 'power_zone') {
        zone = Math.min(7, Math.max(1, pwr.value || 2));
        color = INTERVALS_COLORS[zone] || INTERVALS_COLORS[2];
        zoneName = INTERVALS_ZONE_NAMES[zone];
        const hMap = { 1: 38, 2: 60, 3: 78, 4: 92, 5: 110, 6: 128, 7: 140 };
        heightStart = hMap[zone] || 60;
        heightEnd = heightStart;
        label = `Zona ${zone} (${dur > 0 ? formatSecsToMinSec(dur) : ''})`;
        shortLabel = `Z${zone}`;
      } else if (units === '%ftp') {
        const startP = pwr.start !== undefined ? pwr.start : (pwr.value || 70);
        const endP = pwr.end !== undefined ? pwr.end : startP;
        const startW = Math.round(ftp * (startP / 100));
        const endW = Math.round(ftp * (endP / 100));

        heightStart = Math.min(142, Math.max(14, Math.round((startP / 100) * 92)));
        heightEnd = Math.min(142, Math.max(14, Math.round((endP / 100) * 92)));

        const avgP = (startP + endP) / 2;
        const bikePcts = state.athleteStatus?.thresholds?.disciplines?.cycling?.power_zone_pcts || [55, 75, 90, 105, 120, 150, 999];
        zone = 7;
        for (let i = 0; i < 7; i++) {
          if (avgP <= bikePcts[i]) {
            zone = i + 1;
            break;
          }
        }
        color = INTERVALS_COLORS[zone] || INTERVALS_COLORS[2];
        zoneName = INTERVALS_ZONE_NAMES[zone];

        if (startP !== endP) {
          isRamp = true;
          label = `Rampa: ${startW}W - ${endW}W (${startP}% - ${endP}% FTP)`;
          shortLabel = `${startW}-${endW}W`;
        } else {
          label = `${startW}W (${startP}% FTP)`;
          shortLabel = `${startW}W`;
        }
      }
    } else if (pace) {
      const units = pace.units || '';
      if (units === 'pace_zone') {
        zone = Math.min(7, Math.max(1, pace.value || 2));
        color = INTERVALS_COLORS[zone] || INTERVALS_COLORS[2];
        zoneName = INTERVALS_ZONE_NAMES[zone];
        const hMap = { 1: 38, 2: 60, 3: 78, 4: 92, 5: 110, 6: 128, 7: 140 };
        heightStart = hMap[zone] || 60;
        heightEnd = heightStart;
        label = `Zona ${zone} Ritmo`;
        shortLabel = `Z${zone}`;
      }
    } else if (hr) {
      const units = hr.units || '';
      if (units === 'hr_zone') {
        zone = Math.min(7, Math.max(1, hr.value || 2));
        color = INTERVALS_COLORS[zone] || INTERVALS_COLORS[2];
        zoneName = INTERVALS_ZONE_NAMES[zone];
        const hMap = { 1: 38, 2: 60, 3: 78, 4: 92, 5: 110, 6: 128, 7: 140 };
        heightStart = hMap[zone] || 60;
        heightEnd = heightStart;
        label = `Zona ${zone} Pulso`;
        shortLabel = `Z${zone} FC`;
      }
    } else if (dist > 0) {
      zone = 2;
      color = INTERVALS_COLORS[2];
      zoneName = INTERVALS_ZONE_NAMES[2];
      heightStart = 60;
      heightEnd = 60;
      label = `${dist}m Ritmo aeróbico`;
      shortLabel = `${dist}m`;
    } else {
      zone = 2;
      color = INTERVALS_COLORS[2];
      zoneName = INTERVALS_ZONE_NAMES[2];
      heightStart = 60;
      heightEnd = 60;
      label = dur > 0 ? `${formatSecsToMinSec(dur)}` : 'Intervalo';
      shortLabel = dur > 0 ? `${Math.round(dur/60)}'` : '';
    }

    const blockObj = {
      duration: dur > 0 ? dur : (dist > 0 ? dist * 1.5 : 60),
      distance: dist,
      zone,
      color,
      zoneName,
      label,
      shortLabel,
      isRamp,
      heightStart,
      heightEnd,
      isRest,
      isMax,
      repInfo,
      _explicitZone: Boolean(pwr || pace || hr)
    };

    enrichBlockTargetDetails(blockObj, sportType);
    blocks.push(blockObj);
  }

  for (const s of rawSteps) {
    processStep(s);
  }

  return blocks;
}

function parseDescriptionWorkoutSteps(desc, name, sportType, plannedDurSec, targetZones) {
  if (targetZones && typeof targetZones === 'object') {
    const blocks = [];
    const zMap = { Z1: 1, Z2: 2, Z3: 3, Z4: 4, Z5: 5, Z6: 6, Z7: 7 };
    for (const [zKey, secs] of Object.entries(targetZones)) {
      if (secs > 0) {
        const zNum = zMap[zKey] || 2;
        const hMap = { 1: 38, 2: 60, 3: 78, 4: 92, 5: 110, 6: 128, 7: 140 };
        const b = {
          duration: secs,
          distance: 0,
          zone: zNum,
          color: INTERVALS_COLORS[zNum] || INTERVALS_COLORS[2],
          zoneName: INTERVALS_ZONE_NAMES[zNum] || zKey,
          label: `${zKey} (${Math.round(secs/60)} min)`,
          shortLabel: `${Math.round(secs/60)}' ${zKey}`,
          isRamp: false,
          heightStart: hMap[zNum] || 60,
          heightEnd: hMap[zNum] || 60,
          isRest: false,
          isMax: false,
          repInfo: null
        };
        enrichBlockTargetDetails(b, sportType);
        blocks.push(b);
      }
    }
    if (blocks.length > 0) return blocks;
  }

  const fullText = `${name || ''} ${desc || ''}`;
  const regex = /(\d+)\s*(?:'|min|m)\s*(?:en\s*)?(z[1-7]|umbral|tempo|suave|fuerte)/gi;
  let match;
  const parsedBlocks = [];
  while ((match = regex.exec(fullText)) !== null) {
    const mins = parseInt(match[1], 10);
    const zStr = match[2].toLowerCase();
    let zNum = 2;
    if (zStr.includes('z1') || zStr.includes('suave')) zNum = 1;
    else if (zStr.includes('z2')) zNum = 2;
    else if (zStr.includes('z3') || zStr.includes('tempo')) zNum = 3;
    else if (zStr.includes('z4') || zStr.includes('umbral')) zNum = 4;
    else if (zStr.includes('z5') || zStr.includes('fuerte')) zNum = 5;
    else if (zStr.includes('z6')) zNum = 6;
    else if (zStr.includes('z7')) zNum = 7;

    const hMap = { 1: 38, 2: 60, 3: 78, 4: 92, 5: 110, 6: 128, 7: 140 };
    const b = {
      duration: mins * 60,
      distance: 0,
      zone: zNum,
      color: INTERVALS_COLORS[zNum] || INTERVALS_COLORS[2],
      zoneName: INTERVALS_ZONE_NAMES[zNum] || `Z${zNum}`,
      label: `Zona ${zNum} (${mins} min)`,
      shortLabel: `${mins}' Z${zNum}`,
      isRamp: false,
      heightStart: hMap[zNum] || 60,
      heightEnd: hMap[zNum] || 60,
      isRest: false,
      isMax: false,
      repInfo: null
    };
    enrichBlockTargetDetails(b, sportType);
    parsedBlocks.push(b);
  }

  if (parsedBlocks.length > 0) return parsedBlocks;

  const total = plannedDurSec > 0 ? plannedDurSec : 3600;
  const wu = Math.round(total * 0.2);
  const main = Math.round(total * 0.65);
  const cd = total - wu - main;

  const bWu = {
    duration: wu,
    distance: 0,
    zone: 1,
    color: INTERVALS_COLORS[1],
    zoneName: INTERVALS_ZONE_NAMES[1],
    label: `Calentamiento (${Math.round(wu/60)} min)`,
    shortLabel: `${Math.round(wu/60)}' Z1`,
    isRamp: false,
    heightStart: 38,
    heightEnd: 38,
    isRest: false,
    isMax: false,
    repInfo: null
  };
  enrichBlockTargetDetails(bWu, sportType);

  const bMain = {
    duration: main,
    distance: 0,
    zone: 2,
    color: INTERVALS_COLORS[2],
    zoneName: INTERVALS_ZONE_NAMES[2],
    label: `Parte Principal Aeróbica (${Math.round(main/60)} min)`,
    shortLabel: `${Math.round(main/60)}' Z2`,
    isRamp: false,
    heightStart: 60,
    heightEnd: 60,
    isRest: false,
    isMax: false,
    repInfo: null
  };
  enrichBlockTargetDetails(bMain, sportType);

  const bCd = {
    duration: cd,
    distance: 0,
    zone: 1,
    color: INTERVALS_COLORS[1],
    zoneName: INTERVALS_ZONE_NAMES[1],
    label: `Enfriamiento / Vuelta a la Calma (${Math.round(cd/60)} min)`,
    shortLabel: `${Math.round(cd/60)}' Z1`,
    isRamp: false,
    heightStart: 38,
    heightEnd: 38,
    isRest: false,
    isMax: false,
    repInfo: null
  };
  enrichBlockTargetDetails(bCd, sportType);

  return [bWu, bMain, bCd];
}

function renderPlannedWorkoutChart(ev) {
  const sport = ev.sport_type || 'other';
  const isNote = ev.is_note || ev.category === 'NOTE';
  const wdoc = ev.workout_doc || {};
  const rawSteps = wdoc.steps || [];

  let blocks = [];
  if (rawSteps.length > 0) {
    blocks = flattenWorkoutSteps(rawSteps, sport, state.athleteStatus?.thresholds?.ftp || 348);
  } else if (!isNote && (sport === 'cycling' || sport === 'running' || sport === 'swimming')) {
    blocks = parseDescriptionWorkoutSteps(ev.description, ev.name, sport, ev.planned_duration_seconds, ev.target_zones);
  }

  if (blocks.length === 0) return '';

  // Store globally so the interactive tooltip card can access all target details
  window._currentWorkoutBlocks = blocks;

  const totalDuration = blocks.reduce((sum, b) => sum + (b.duration || 60), 0);
  const totalDist = wdoc.distance || ev.planned_distance_meters || 0;

  const svgWidth = 1000;
  const svgHeight = 160;
  const baselineY = 138;
  const threshY = baselineY - 92;

  let currentX = 0;
  const stepElements = [];

  // Helper for crisp Image-2 borderless top-rounded vertical bar path (aspect-ratio compensated for 1000x160 viewBox)
  function buildPlannedTopRoundedBarPath(x, y, w, h, rxMax = 7.5, ryMax = 4.5) {
    const gap = w > 6 ? 2.2 : (w > 2.8 ? 1.0 : 0);
    const bx = x + gap / 2;
    const bw = Math.max(1.2, w - gap);
    const rx = Math.min(rxMax, bw / 2);
    const ry = Math.min(ryMax, h / 2);
    const bottom = y + h;
    return `M ${bx.toFixed(1)},${bottom.toFixed(1)} L ${bx.toFixed(1)},${(y + ry).toFixed(1)} Q ${bx.toFixed(1)},${y.toFixed(1)} ${(bx + rx).toFixed(1)},${y.toFixed(1)} L ${(bx + bw - rx).toFixed(1)},${y.toFixed(1)} Q ${(bx + bw).toFixed(1)},${y.toFixed(1)} ${(bx + bw).toFixed(1)},${(y + ry).toFixed(1)} L ${(bx + bw).toFixed(1)},${bottom.toFixed(1)} Z`;
  }

  blocks.forEach((b, idx) => {
    const blockW = (b.duration / totalDuration) * svgWidth;
    const x = currentX;
    currentX += blockW;

    if (b.isRamp) {
      const gap = blockW > 6 ? 2.2 : (blockW > 2.8 ? 1.0 : 0);
      const bx = x + gap / 2;
      const bw = Math.max(1.2, blockW - gap);
      const y1 = baselineY - b.heightStart;
      const y2 = baselineY - b.heightEnd;
      const pts = `${bx.toFixed(1)},${baselineY} ${bx.toFixed(1)},${y1.toFixed(1)} ${(bx + bw).toFixed(1)},${y2.toFixed(1)} ${(bx + bw).toFixed(1)},${baselineY}`;
      stepElements.push(`
        <polygon points="${pts}" fill="${b.color}" fill-opacity="0.92" stroke="none"
          class="transition-opacity hover:opacity-100 opacity-95 cursor-pointer"
          onmouseenter="window.showWorkoutStepTip(event, ${idx})"
          onmousemove="window.moveWorkoutStepTip(event)"
          onmouseleave="window.hideWorkoutStepTip()"
          onclick="window.showWorkoutStepTip(event, ${idx})" />
      `);
    } else {
      const y = baselineY - b.heightStart;
      const h = b.heightStart;
      const barPath = buildPlannedTopRoundedBarPath(x, y, blockW, h);
      stepElements.push(`
        <path d="${barPath}" fill="${b.color}" fill-opacity="0.92" stroke="none"
          class="transition-opacity hover:opacity-100 opacity-95 cursor-pointer"
          onmouseenter="window.showWorkoutStepTip(event, ${idx})"
          onmousemove="window.moveWorkoutStepTip(event)"
          onmouseleave="window.hideWorkoutStepTip()"
          onclick="window.showWorkoutStepTip(event, ${idx})" />
      `);
    }

    if (blockW > 38 && b.shortLabel) {
      const midX = x + blockW / 2;
      const textY = Math.min(baselineY - 6, (baselineY - Math.max(b.heightStart, b.heightEnd)) + 14);
      stepElements.push(`
        <text x="${midX.toFixed(1)}" y="${textY.toFixed(1)}" text-anchor="middle" fill="#ffffff" font-size="9.5" font-weight="bold" font-family="monospace" pointer-events="none" opacity="0.95">${b.shortLabel}</text>
      `);
    }
  });

  const isSwim = sport === 'swimming';
  const zoneTimesRaw = wdoc.zoneTimes || [];
  const hasRawZT = !isSwim && zoneTimesRaw.some(zt => (zt.secs || 0) > 0);
  let ribbonSegments = [];
  let legendPills = [];
  let useSwimDistance = false;
  let activeTotalMeters = 0;

  if (isSwim) {
    // Swimming: ALWAYS show zones by DISTANCE (meters), not by time
    const zAgg = {};
    blocks.forEach(b => {
      if (b.isRest || !b.distance || b.distance <= 0) return;
      const key = b.isMax ? 'MAX' : `Z${b.zone || 2}`;
      if (!zAgg[key]) {
        zAgg[key] = {
          order: b.isMax ? 7.5 : (typeof b.zone === 'number' ? b.zone : 2),
          name: b.zoneName || key,
          color: b.color,
          meters: 0
        };
      }
      zAgg[key].meters += b.distance;
      activeTotalMeters += b.distance;
    });

    if (activeTotalMeters === 0 && ev.target_zones_meters && typeof ev.target_zones_meters === 'object') {
      const zOrder = ['Z1', 'Z2', 'Z3', 'Z4', 'Z5', 'Z6', 'Z7'];
      zOrder.forEach((zKey, idx) => {
        const mVal = Number(ev.target_zones_meters[zKey] || 0);
        if (mVal > 0) {
          const zNum = idx + 1;
          zAgg[zKey] = {
            order: zNum,
            name: INTERVALS_ZONE_NAMES[zNum] || zKey,
            color: INTERVALS_COLORS[zNum] || '#009e00',
            meters: mVal
          };
          activeTotalMeters += mVal;
        }
      });
    }

    if (activeTotalMeters > 0) {
      useSwimDistance = true;
      Object.values(zAgg).sort((a, b) => a.order - b.order).forEach(item => {
        const pct = Math.round((item.meters / activeTotalMeters) * 100);
        const mVal = Math.round(item.meters);
        ribbonSegments.push(`
          <div style="width: ${(item.meters / activeTotalMeters * 100).toFixed(1)}%; background-color: ${item.color};" class="h-2.5 first:rounded-l-full last:rounded-r-full transition-opacity hover:opacity-85" title="${item.name}: ${mVal} m (${pct}%)"></div>
        `);
        legendPills.push(`
          <div class="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-50/90 border border-slate-200/70 text-[11px] font-mono">
            <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${item.color};"></span>
            <span class="font-semibold text-slate-800">${item.name}</span>
            <span class="text-slate-500">${mVal} m <span class="text-slate-400">(${pct}%)</span></span>
          </div>
        `);
      });
    }
  }

  if (!useSwimDistance && hasRawZT) {
    const activeTotal = zoneTimesRaw.reduce((acc, zt) => acc + (zt.secs || 0), 0) || totalDuration;
    zoneTimesRaw.filter(zt => (zt.secs || 0) > 0).forEach(zt => {
      const pct = Math.round((zt.secs / activeTotal) * 100);
      const color = zt.color || INTERVALS_COLORS[zt.zone || 2] || '#009e00';
      const name = zt.name || zt.id;
      const mins = Math.round(zt.secs / 60);
      const wattsRange = (zt.minWatts && zt.maxWatts && zt.maxWatts < 9000) ? `${zt.minWatts}-${zt.maxWatts}W` : (zt.percentRange || '');

      ribbonSegments.push(`
        <div style="width: ${(zt.secs / activeTotal * 100).toFixed(1)}%; background-color: ${color};" class="h-2.5 first:rounded-l-full last:rounded-r-full transition-opacity hover:opacity-85" title="${name}: ${mins}m (${pct}%)"></div>
      `);

      legendPills.push(`
        <div class="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-50/90 border border-slate-200/70 text-[11px] font-mono">
          <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${color};"></span>
          <span class="font-semibold text-slate-800">${name}</span>
          <span class="text-slate-500">${mins}m <span class="text-slate-400">(${pct}%)</span></span>
          ${wattsRange ? `<span class="text-slate-400 text-[10px] hidden sm:inline pl-1 border-l border-slate-200">${wattsRange}</span>` : ''}
        </div>
      `);
    });
  } else if (!useSwimDistance) {
    const zAgg = {};
    let activeTotal = 0;
    blocks.forEach(b => {
      if (b.isRest) return;
      const key = b.isMax ? 'MAX' : `Z${b.zone || 2}`;
      if (!zAgg[key]) {
        zAgg[key] = { name: b.zoneName || key, color: b.color, secs: 0 };
      }
      zAgg[key].secs += b.duration;
      activeTotal += b.duration;
    });

    Object.values(zAgg).forEach(item => {
      const pct = Math.round((item.secs / (activeTotal || 1)) * 100);
      const mins = Math.round(item.secs / 60);
      ribbonSegments.push(`
        <div style="width: ${(item.secs / (activeTotal || 1) * 100).toFixed(1)}%; background-color: ${item.color};" class="h-2.5 first:rounded-l-full last:rounded-r-full transition-opacity hover:opacity-85" title="${item.name}: ${mins}m (${pct}%)"></div>
      `);
      legendPills.push(`
        <div class="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-50/90 border border-slate-200/70 text-[11px] font-mono">
          <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${item.color};"></span>
          <span class="font-semibold text-slate-800">${item.name}</span>
          <span class="text-slate-500">${mins}m <span class="text-slate-400">(${pct}%)</span></span>
        </div>
      `);
    });
  }

  return `
    <div class="mt-4 p-4 sm:p-5 rounded-2xl bg-white border border-slate-200/80 shadow-[0_1px_3px_rgba(15,23,42,0.04)]">
      <!-- Chart Header & Metrics -->
      <div class="flex items-center justify-between pb-3 mb-3 border-b border-slate-100 flex-wrap gap-2">
        <div class="flex items-center gap-2.5">
          ${getSportBadge(sport, 'md')}
          <div>
            <h4 class="text-xs font-bold uppercase tracking-wider text-slate-800 flex items-center gap-1.5">
              Estructura Planificada Intervals.icu
              <span class="text-[10px] px-2 py-0.5 rounded-full font-mono font-medium bg-sky-50 text-[#0284c7] border border-sky-200/70">Zonas &amp; Perfil</span>
            </h4>
            <p class="text-[11px] text-slate-400">Pulsa o pasa el cursor por cada bloque para ver sus rangos objetivo de potencia, ritmo y pulso.</p>
          </div>
        </div>
        
        <div class="flex items-center gap-1.5 flex-wrap">
          ${wdoc.normalized_power ? `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-mono bg-amber-50 text-amber-700 border border-amber-200/70" title="Potencia Normalizada Prevista">NP: ${Math.round(wdoc.normalized_power)}W</span>` : ''}
          ${wdoc.average_watts ? `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-mono bg-slate-50 text-slate-700 border border-slate-200/80" title="Potencia Media Prevista">P.Med: ${Math.round(wdoc.average_watts)}W</span>` : ''}
          ${wdoc.variability_index ? `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-mono bg-purple-50 text-purple-700 border border-purple-200/70" title="Índice de Variabilidad">VI: ${wdoc.variability_index.toFixed(2)}</span>` : ''}
          ${ev.planned_load ? `<span class="px-2.5 py-0.5 rounded-full text-[11px] font-mono bg-amber-50 text-amber-700 border border-amber-200/70 font-bold">${ev.planned_load} TSS</span>` : ''}
        </div>
      </div>

      <!-- SVG Stepped Chart (Borderless Rounded-Cap Editorial Style) -->
      <div class="relative bg-white pt-1 pb-1 overflow-hidden">
        <svg viewBox="0 0 ${svgWidth} ${svgHeight}" class="w-full h-40 sm:h-48 overflow-visible select-none" preserveAspectRatio="none">
          <!-- Grid lines -->
          <line x1="0" y1="${threshY}" x2="${svgWidth}" y2="${threshY}" stroke="#d97706" stroke-dasharray="3,4" stroke-width="1" opacity="0.55" />
          <text x="${svgWidth - 6}" y="${threshY - 4}" text-anchor="end" fill="#d97706" font-size="8.5" font-family="monospace" font-weight="600" opacity="0.85">100% Umbral / ${isSwim ? 'CSS' : (sport === 'cycling' ? 'FTP' : 'Ritmo')}</text>

          <line x1="0" y1="${baselineY - 46}" x2="${svgWidth}" y2="${baselineY - 46}" stroke="#cbd5e1" stroke-dasharray="2,4" stroke-width="0.8" opacity="0.65" />
          <text x="${svgWidth - 6}" y="${baselineY - 50}" text-anchor="end" fill="#94a3b8" font-size="8.5" font-family="monospace">50%</text>

          <!-- Baseline ground (clean hairline) -->
          <line x1="0" y1="${baselineY}" x2="${svgWidth}" y2="${baselineY}" stroke="#e2e8f0" stroke-width="1" />

          <!-- Step blocks -->
          ${stepElements.join('')}

          <!-- Time axis labels -->
          <text x="4" y="${svgHeight - 4}" fill="#94a3b8" font-size="9" font-family="monospace">0:00</text>
          <text x="${svgWidth / 2}" y="${svgHeight - 4}" text-anchor="middle" fill="#64748b" font-size="9" font-family="monospace">${formatSecsToMinSec(Math.round(totalDuration / 2))}</text>
          <text x="${svgWidth - 4}" y="${svgHeight - 4}" text-anchor="end" fill="#64748b" font-size="9" font-family="monospace">${formatSecsToMinSec(totalDuration)} ${totalDist > 0 ? `• ${(totalDist >= 1000 && sport !== 'swimming') ? (totalDist/1000).toFixed(1)+'km' : Math.round(totalDist)+'m'}` : ''}</text>
        </svg>
      </div>

      <!-- Zone Distribution Ribbon -->
      <div class="mt-3.5 pt-3 border-t border-slate-100">
        <div class="flex items-center justify-between mb-2">
          <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400">${useSwimDistance ? 'Distribución de Distancia en Zonas (Intervals.icu)' : 'Distribución de Tiempo en Zonas (Intervals.icu)'}</span>
          <span class="text-[10px] font-mono text-slate-500">${useSwimDistance ? `${Math.round(activeTotalMeters)} m total` : `${formatSecsToMinSec(totalDuration)} total`}</span>
        </div>

        <!-- Ribbon Bar -->
        <div class="w-full flex gap-[1.5px] rounded-full overflow-hidden bg-slate-100 p-[1px] mb-2.5">
          ${ribbonSegments.join('')}
        </div>

        <!-- Legend Pills -->
        <div class="flex flex-wrap gap-1.5">
          ${legendPills.join('')}
        </div>
      </div>
    </div>
  `;
}

// Interactive Floating Card Handlers (Crisp Light Editorial Glass Tooltip)
window.showWorkoutStepTip = function(e, stepIdx) {
  const blocks = window._currentWorkoutBlocks || [];
  const b = blocks[stepIdx];
  if (!b) return;

  const isClick = e.type === 'click';
  if (isClick) {
    window._workoutStepTipPinned = true;
  }

  let tip = document.getElementById('planned-workout-tooltip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'planned-workout-tooltip';
    document.body.appendChild(tip);

    document.addEventListener('click', (evt) => {
      if (!evt.target.closest('svg') && !evt.target.closest('#planned-workout-tooltip')) {
        window._workoutStepTipPinned = false;
        window.hideWorkoutStepTip(true);
      }
    });
  }

  tip.className = window._workoutStepTipPinned
    ? 'fixed pointer-events-auto z-[9999] hidden transition-opacity duration-75'
    : 'fixed pointer-events-none z-[9999] hidden transition-opacity duration-75';

  const title = b.repInfo
    ? `${b.repInfo.groupLabel} (Rep ${b.repInfo.repIndex}/${b.repInfo.repTotal})`
    : (b.label || `Intervalo #${stepIdx + 1}`);

  tip.innerHTML = `
    <div class="p-3.5 bg-white/95 border border-slate-200/90 rounded-2xl shadow-[0_14px_36px_rgba(15,23,42,0.14)] backdrop-blur-md w-72 sm:w-80 text-xs text-slate-800">
      <!-- Card Header -->
      <div class="flex items-center justify-between pb-2 mb-2.5 border-b border-slate-100">
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background-color: ${b.color};"></span>
          <span class="font-bold text-slate-900 truncate tracking-tight">${title}</span>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <span class="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold shrink-0" style="background-color: ${b.color}18; color: ${b.color}; border: 1px solid ${b.color}40;">
            ${b.zoneName}
          </span>
          <button onclick="window._workoutStepTipPinned=false; window.hideWorkoutStepTip(true);" class="text-slate-400 hover:text-slate-700 w-5 h-5 inline-flex items-center justify-center rounded-full hover:bg-slate-100 text-xs font-bold leading-none cursor-pointer transition-colors" title="Cerrar">✕</button>
        </div>
      </div>

      <!-- Duration & Distance / Rep Pill Grid -->
      <div class="grid grid-cols-2 gap-2 mb-2.5 font-mono text-[11px]">
        <div class="bg-slate-50/90 px-2.5 py-1.5 rounded-xl border border-slate-100">
          <span class="text-[9.5px] text-slate-400 block uppercase font-semibold">Duración</span>
          <span class="font-bold text-amber-700">${formatSecsToMinSec(b.duration)}</span>
        </div>
        <div class="bg-slate-50/90 px-2.5 py-1.5 rounded-xl border border-slate-100">
          <span class="text-[9.5px] text-slate-400 block uppercase font-semibold">${b.distance > 0 ? 'Distancia' : (b.repInfo ? 'Repetición' : 'Tipo')}</span>
          <span class="font-bold text-[#0284c7]">${b.distance > 0 ? b.distance + ' m' : (b.repInfo ? b.repInfo.repIndex + '/' + b.repInfo.repTotal : (b.isRest ? 'Pausa' : 'Intervalo'))}</span>
        </div>
      </div>

      <!-- Target Range Highlight Box -->
      <div class="p-2.5 rounded-xl bg-amber-50/60 border border-amber-200/75 mb-2">
        <div class="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-amber-800 mb-0.5">
          <span>Rango Objetivo</span>
          <span class="text-[9px] font-mono font-normal text-amber-700/80">${b.targetMetricType || 'Intensidad'}</span>
        </div>
        <div class="text-[12.5px] font-mono font-bold text-slate-900 leading-snug">
          ${b.targetRange}
        </div>
        ${b.targetSubtext ? `<div class="text-[10px] font-mono text-slate-500 mt-0.5">${b.targetSubtext}</div>` : ''}
      </div>

      <!-- Secondary Target / Expected HR -->
      ${b.secondaryTarget ? `
        <div class="flex items-center justify-between text-[10.5px] font-mono px-2.5 py-1.5 rounded-xl bg-slate-50/90 border border-slate-100 text-slate-700 mb-2">
          <span class="text-slate-500 flex items-center gap-1"><span>${b.secondaryIcon || '❤️'}</span> ${b.secondaryLabel}:</span>
          <span class="font-bold text-emerald-700">${b.secondaryTarget}</span>
        </div>
      ` : ''}

      <!-- Physiological Focus / Purpose -->
      <div class="text-[10px] text-slate-500 leading-snug flex items-start gap-1.5 pt-1.5 border-t border-slate-100">
        <span class="text-amber-500 shrink-0 text-xs">💡</span>
        <span>${b.physioFocus || 'Adaptación al estímulo de entrenamiento'}</span>
      </div>
    </div>
  `;

  tip.classList.remove('hidden');

  const tipWidth = 320;
  const tipHeight = 230;
  let x = e.clientX + 14;
  let y = e.clientY - 110;

  if (x + tipWidth > window.innerWidth - 10) {
    x = e.clientX - tipWidth - 14;
  }
  if (x < 10) x = 10;
  if (y + tipHeight > window.innerHeight - 10) {
    y = window.innerHeight - tipHeight - 10;
  }
  if (y < 10) y = 10;

  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
};

window.moveWorkoutStepTip = function(e) {
  if (window._workoutStepTipPinned) return;
  const tip = document.getElementById('planned-workout-tooltip');
  if (!tip || tip.classList.contains('hidden')) return;

  const tipWidth = 320;
  const tipHeight = 230;
  let x = e.clientX + 14;
  let y = e.clientY - 110;

  if (x + tipWidth > window.innerWidth - 10) {
    x = e.clientX - tipWidth - 14;
  }
  if (x < 10) x = 10;
  if (y + tipHeight > window.innerHeight - 10) {
    y = window.innerHeight - tipHeight - 10;
  }
  if (y < 10) y = 10;

  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
};

window.hideWorkoutStepTip = function(force = false) {
  if (window._workoutStepTipPinned && !force) return;
  const tip = document.getElementById('planned-workout-tooltip');
  if (tip) tip.classList.add('hidden');
};

// Planned Workout Modal (Intervals.icu)
async function openPlannedModal(eventId) {
  const modal = document.getElementById('planned-modal');
  const content = document.getElementById('planned-modal-content');
  if (!modal || !content) return;

  modal.classList.remove('hidden');

  // Find in local week data first for instant rendering
  let eventItem = null;
  if (state.weekData && state.weekData.days) {
    for (const d of state.weekData.days) {
      const match = (d.planned || []).find(p => String(p.id) === String(eventId));
      if (match) {
        eventItem = match;
        break;
      }
    }
  }

  if (eventItem) {
    renderPlannedModalContent(eventItem);
  } else {
    content.innerHTML = `
      <div class="py-16 flex flex-col items-center justify-center text-slate-400">
        <svg class="animate-spin h-8 w-8 text-amber-400 mb-3" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg>
        <span class="text-xs">Cargando sesión de Intervals.icu...</span>
      </div>
    `;
  }

  // Fetch complete details from backend /api/planned/{id}
  try {
    const res = await fetch(`/api/planned/${eventId}`);
    if (res.ok) {
      const freshData = await res.json();
      renderPlannedModalContent(freshData);
    }
  } catch (err) {
    console.warn('Error fetching fresh planned details:', err);
  }
}

function renderPlannedModalContent(ev) {
  const content = document.getElementById('planned-modal-content');
  if (!content) return;

  const existingDateEditorEl = document.getElementById('planned-date-editor');
  const wasDateEditorOpen = Boolean(
    existingDateEditorEl &&
    !existingDateEditorEl.classList.contains('hidden') &&
    state.currentPlannedEvent &&
    String(state.currentPlannedEvent.id) === String(ev.id)
  );
  const previousDraftDate = wasDateEditorOpen ? document.getElementById('input-planned-new-date')?.value : null;
  const previousDraftName = wasDateEditorOpen ? document.getElementById('input-planned-new-name')?.value : null;
  const previousDraftDesc = wasDateEditorOpen ? document.getElementById('input-planned-new-desc')?.value : null;

  state.currentPlannedEvent = ev;

  // Reset edit wrench button highlight when switching to a different event
  const wrenchBtn = document.getElementById('btn-edit-planned-date');
  if (wrenchBtn && !wasDateEditorOpen) {
    wrenchBtn.classList.remove('bg-amber-100', 'text-amber-700', 'border-amber-300');
  }

  const sportIcon = getSportIcon(ev.sport_type);
  const durMins = Math.round((ev.planned_duration_seconds || 0) / 60);
  const durHours = durMins >= 60 ? `${(durMins / 60).toFixed(1)} h` : `${durMins} min`;
  const distKm = ev.planned_distance_meters > 0 
    ? `${(ev.planned_distance_meters / (ev.sport_type === 'swimming' ? 1 : 1000)).toFixed(ev.sport_type === 'swimming' ? 0 : 2)} ${ev.sport_type === 'swimming' ? 'm' : 'km'}` 
    : '';

  const isNote = ev.is_note || ev.category === 'NOTE';
  const badgeText = isNote ? 'Nota del Entrenador' : 'Intervals.icu • Planificado';
  const badgeColor = isNote ? 'bg-indigo-500/10 text-indigo-400 border-indigo-500/20' : 'bg-amber-500/10 text-amber-400 border-amber-500/20';

  // Format description text cleanly and make URLs (e.g. YouTube video links) directly clickable
  let rawDesc = (ev.description || '').trim();
  let descHtml = '';
  if (rawDesc) {
    descHtml = rawDesc
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/(https?:\/\/[^\s<>"')\]}]+)/gi, (url) => {
        const cleanUrl = url.replace(/[.,;:!?]+$/, '');
        const trailing = url.slice(cleanUrl.length);
        return `<a href="${cleanUrl}" target="_blank" rel="noopener noreferrer" class="text-[#0284c7] hover:text-[#0369a1] underline decoration-[#0284c7]/60 hover:decoration-[#0369a1] font-semibold break-all">${cleanUrl}</a>${trailing}`;
      })
      .replace(/\n\n/g, '<div class="my-2 border-t border-slate-200"></div>')
      .replace(/\n/g, '<br/>');
  } else {
    descHtml = '<span class="text-slate-500 italic">No hay descripción adicional de texto en Intervals.icu para esta sesión.</span>';
  }

  // Target Zones preview if present (Swimming -> distance in meters; others -> time in minutes)
  let zonesHtml = '';
  if (ev.sport_type === 'swimming' && ev.target_zones_meters && Object.keys(ev.target_zones_meters).length > 0) {
    const tzm = ev.target_zones_meters;
    const zList = ['Z1', 'Z2', 'Z3', 'Z4', 'Z5', 'Z6', 'Z7'].filter(z => (tzm[z] || 0) > 0);
    if (zList.length > 0) {
      const zPills = zList.map(z => {
        const meters = Math.round(tzm[z] || 0);
        return `
          <div class="p-2 rounded-lg bg-white border border-slate-200 text-center font-mono shadow-2xs">
            <span class="text-[10px] text-slate-500 block">${z}</span>
            <span class="text-xs font-bold text-slate-900">${meters} m</span>
          </div>
        `;
      }).join('');

      zonesHtml = `
        <div class="mt-4 pt-4 border-t border-slate-200">
          <span class="text-xs font-semibold uppercase tracking-wider text-slate-600 block mb-2">Distribución Estimada por Zonas (metros)</span>
          <div class="grid grid-cols-3 sm:grid-cols-5 gap-2">
            ${zPills}
          </div>
        </div>
      `;
    }
  } else if (ev.sport_type !== 'strength' && ev.target_zones && Object.keys(ev.target_zones).length > 0) {
    const tz = ev.target_zones;
    const allKeys = ['Z1', 'Z2', 'Z3', 'Z4', 'Z5', 'Z6', 'Z7'];
    const zList = allKeys.filter((z, idx) => idx < 5 || (tz[z] || 0) > 0);
    const hasZones = zList.some(z => (tz[z] || 0) > 0);
    if (hasZones) {
      const zPills = zList.map(z => {
        const secs = tz[z] || 0;
        const mins = Math.round(secs / 60);
        return `
          <div class="p-2 rounded-lg bg-white border border-slate-200 text-center font-mono shadow-2xs">
            <span class="text-[10px] text-slate-500 block">${z}</span>
            <span class="text-xs font-bold text-slate-900">${mins}m</span>
          </div>
        `;
      }).join('');

      zonesHtml = `
        <div class="mt-4 pt-4 border-t border-slate-200">
          <span class="text-xs font-semibold uppercase tracking-wider text-slate-600 block mb-2">Distribución Planificada por Zonas</span>
          <div class="grid grid-cols-5 sm:grid-cols-7 gap-2">
            ${zPills}
          </div>
        </div>
      `;
    }
  }

  const chartHtml = renderPlannedWorkoutChart(ev);

  content.innerHTML = `
    <!-- Header (padded right for wrench & close X icons) -->
    <div class="flex items-start justify-between pr-20 pb-4 mb-4 border-b border-slate-200">
      <div>
        <div class="flex items-center gap-2 mb-1.5 flex-wrap">
          ${getSportBadge(ev.sport_type, 'md')}
          <h2 class="text-lg font-bold text-slate-900">${ev.name}</h2>
          <span class="px-2.5 py-0.5 rounded-full text-[10px] font-medium border ${badgeColor}">
            ${badgeText}
          </span>
        </div>
        <div class="flex items-center gap-2 text-xs text-slate-500 font-mono">
          <span id="planned-modal-date-label">📅 ${ev.date || 'Esta semana'}</span>
          ${ev.start_time ? `<span>• ${ev.start_time.substring(11, 16) || ''}</span>` : ''}
        </div>
      </div>
    </div>

    <!-- Collapsible Editor Panel: Date, Title & Description for both Workouts & Notes (toggled via top-right wrench icon) -->
    <div id="planned-date-editor" class="${wasDateEditorOpen ? '' : 'hidden'} mb-4 p-4 rounded-xl bg-amber-50/90 border border-amber-200 shadow-2xs space-y-3">
      <div class="flex items-start justify-between gap-2">
        <div>
          <span class="text-xs font-bold text-amber-900 flex items-center gap-1.5">
            <span>✏️</span> ${isNote ? 'Editar Nota del Calendario' : 'Editar Entrenamiento Planificado'}
          </span>
          <span class="text-[11px] text-amber-700 block">Modifica la fecha, el título o el texto. Se sincronizará directamente en Intervals.icu${isNote ? '' : ' recalculando la estructura y zonas'}.</span>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div>
          <label for="input-planned-new-date" class="block text-[10px] font-bold uppercase tracking-wider text-amber-900/80 mb-1">Fecha</label>
          <input type="date" id="input-planned-new-date" value="${previousDraftDate || ev.date || ''}"
                 class="w-full bg-white border border-amber-300 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:outline-none focus:border-[#0284c7] focus:ring-1 focus:ring-[#0284c7]">
        </div>
        <div class="sm:col-span-2">
          <label for="input-planned-new-name" class="block text-[10px] font-bold uppercase tracking-wider text-amber-900/80 mb-1">Título</label>
          <input type="text" id="input-planned-new-name" placeholder="${isNote ? 'Título de la nota' : 'Nombre del entrenamiento'}"
                 class="w-full bg-white border border-amber-300 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-900 focus:outline-none focus:border-[#0284c7] focus:ring-1 focus:ring-[#0284c7]">
        </div>
      </div>

      <div>
        <label for="input-planned-new-desc" class="block text-[10px] font-bold uppercase tracking-wider text-amber-900/80 mb-1">
          ${isNote ? 'Texto de la nota' : 'Texto / Descripción del entrenamiento (sintaxis Intervals.icu)'}
        </label>
        <textarea id="input-planned-new-desc" rows="${isNote ? 5 : 7}" placeholder="${isNote ? 'Escribe el contenido de la nota...' : 'Ej. - 15\' z1\n- 4x 6\' z3\n- 15\' z1'}"
                  class="w-full bg-white border border-amber-300 rounded-lg px-3 py-2 text-xs font-mono leading-relaxed text-slate-900 focus:outline-none focus:border-[#0284c7] focus:ring-1 focus:ring-[#0284c7] resize-y"></textarea>
      </div>

      <div class="flex items-center justify-end gap-2 pt-1">
        <button type="button" onclick="togglePlannedDateEditor(false)"
                class="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 font-medium text-xs transition-colors">
          Cancelar
        </button>
        <button type="button" id="btn-save-planned-date" onclick="savePlannedEventChanges('${ev.id}')"
                class="px-3.5 py-1.5 rounded-lg bg-[#0284c7] hover:bg-[#0369a1] text-white font-semibold text-xs transition-colors shadow-2xs">
          Guardar en Intervals.icu
        </button>
      </div>
      <div id="planned-date-status" class="hidden text-[11px] font-medium"></div>
    </div>

    <!-- Flash confirmation banner after successful save -->
    <div id="planned-save-toast" class="hidden mb-4 px-3.5 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold"></div>

    <!-- Quick Metrics Grid -->
    ${!isNote ? `
      <div class="grid grid-cols-3 gap-3 mb-5">
        <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
          <span class="text-xs text-slate-500 mb-0.5">Tiempo Estimado</span>
          <span class="text-base font-bold font-mono text-slate-900">${durMins > 0 ? durHours : 'Libre'}</span>
        </div>
        <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
          <span class="text-xs text-slate-500 mb-0.5">Distancia</span>
          <span class="text-base font-bold font-mono text-[#0284c7]">${distKm || 'N/A'}</span>
        </div>
        <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col shadow-2xs">
          <span class="text-xs text-slate-500 mb-0.5">Carga Prevista</span>
          <span class="text-base font-bold font-mono text-amber-600">${ev.planned_load ? ev.planned_load + ' TSS' : 'N/A'}</span>
        </div>
      </div>
    ` : ''}

    <!-- Description & Intervals.icu Workout Instructions -->
    <div class="p-4 sm:p-5 rounded-xl bg-slate-50 border border-slate-200 shadow-xs">
      <div class="flex items-center justify-between mb-3 pb-2 border-b border-slate-200">
        <h3 class="text-xs font-bold uppercase tracking-wider text-slate-800 flex items-center gap-1.5">
          <span>📝</span> ${isNote ? 'Contenido de la Nota (Intervals.icu)' : 'Descripción del Entrenamiento (Intervals.icu)'}
        </h3>
        <span class="text-[10px] text-slate-500 font-mono">ID: ${ev.id}</span>
      </div>

      <div class="text-xs font-mono leading-relaxed text-slate-800 bg-white p-3.5 rounded-lg border border-slate-200 max-h-80 overflow-y-auto whitespace-pre-wrap selection:bg-amber-500 selection:text-white shadow-2xs">
${descHtml}
      </div>

      ${chartHtml ? '' : zonesHtml}
    </div>

    <!-- Intervals.icu Planned Workout Stepped Chart & Zones -->
    ${chartHtml}

    <!-- Interactive Planned Workout Chatbot -->
    <div class="p-4 sm:p-5 rounded-xl bg-slate-50 border border-slate-200 shadow-xs mt-5">
      <div class="flex items-center justify-between pb-3 mb-3 border-b border-slate-200">
        <div class="flex items-center gap-2">
          <div class="w-7 h-7 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center font-bold text-sm">
            💬
          </div>
          <div>
            <h4 class="text-xs font-bold text-slate-900">Consulta con tu Entrenador sobre esta sesión planificada</h4>
            <p class="text-[10px] text-slate-500">Pregúntale cómo calentar, a qué vatios/ritmo hacer las series o qué estrategia de hidratación y nutrición seguir.</p>
          </div>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-[10px] font-mono px-2 py-0.5 rounded ${state.athleteStatus?.ai?.has_key ? 'bg-purple-50 text-purple-700 border border-purple-200' : 'bg-white text-slate-600 border border-slate-200'}">
            ${state.athleteStatus?.ai?.has_key ? '🤖 Gemini Coach IA' : '🧠 Motor Experto Triatlón'}
          </span>
        </div>
      </div>

      <!-- Quick prompts for planned workout -->
      <div class="flex flex-wrap gap-1.5 mb-3">
        <button type="button" onclick="setPlannedPrompt('${ev.id}', '¿Cómo estructuro el calentamiento óptimo para esta sesión?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-amber-800 border border-slate-200 transition-colors shadow-2xs">
          Calentamiento óptimo
        </button>
        <button type="button" onclick="setPlannedPrompt('${ev.id}', '¿A qué vatios o ritmo exacto debo hacer las partes principales?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-amber-800 border border-slate-200 transition-colors shadow-2xs">
          Vatios / Ritmos de series
        </button>
        <button type="button" onclick="setPlannedPrompt('${ev.id}', '¿Qué pauta de hidratación y nutrición debo llevar durante la sesión?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-amber-800 border border-slate-200 transition-colors shadow-2xs">
          Nutrición e Hidratación
        </button>
        <button type="button" onclick="setPlannedPrompt('${ev.id}', 'Si noto fatiga acumulada en las piernas, ¿cómo adapto o recorto el volumen?')"
          class="px-2.5 py-1 rounded-full text-[11px] bg-white hover:bg-slate-100 text-amber-800 border border-slate-200 transition-colors shadow-2xs">
          Adaptar por fatiga
        </button>
      </div>

      <!-- Chat history messages container -->
      <div id="planned-chat-messages" class="space-y-3 max-h-64 overflow-y-auto mb-3 p-3 rounded-xl bg-white border border-slate-200 shadow-2xs">
        <!-- Rendered by renderPlannedChatMessages -->
      </div>

      <!-- Chat input form -->
      <form id="form-planned-chat" onsubmit="event.preventDefault(); submitPlannedChatMessage('${ev.id}');" class="flex gap-2">
        <input 
          type="text" 
          id="input-planned-chat"
          placeholder="Haz cualquier pregunta al entrenador sobre esta sesión..." 
          class="flex-1 bg-white border border-slate-300 rounded-xl px-3.5 py-2 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:border-amber-500 transition-colors"
        />
        <button 
          type="submit" 
          id="btn-planned-chat-submit"
          class="px-4 py-2 bg-amber-500 hover:bg-amber-600 text-white font-semibold rounded-xl text-xs transition-all shadow-sm flex items-center gap-1.5"
        >
          <span>Preguntar</span>
          <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"></path></svg>
        </button>
      </form>
    </div>

    <!-- Footer Actions -->
    <div class="mt-5 pt-3 border-t border-slate-200 flex items-center justify-between flex-wrap gap-2 text-xs">
      <a href="https://intervals.icu/events/${ev.id}" target="_blank" rel="noopener"
         class="text-amber-700 hover:text-amber-800 font-semibold flex items-center gap-1 hover:underline">
        <span>Abrir en Intervals.icu</span>
        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"></path></svg>
      </a>

      <button type="button" onclick="closePlannedModal(); switchTab('form');"
        class="px-3.5 py-1.5 rounded-lg bg-purple-50 text-purple-700 hover:bg-purple-100 border border-purple-200 font-semibold transition-colors flex items-center gap-1.5 shadow-2xs">
        <span>💬</span>
        <span>Ir al Chat General del Coach</span>
      </button>
    </div>
  `;

  // Populate editor inputs via DOM .value (preserves quotes, newlines, special chars cleanly)
  const nameInputEl = document.getElementById('input-planned-new-name');
  if (nameInputEl) nameInputEl.value = previousDraftName !== null ? previousDraftName : (ev.name || '');
  const descInputEl = document.getElementById('input-planned-new-desc');
  if (descInputEl) descInputEl.value = previousDraftDesc !== null ? previousDraftDesc : (ev.description || '');

  // Initialize and render planned chat messages
  renderPlannedChatMessages(ev.id, ev);
}

function togglePlannedDateEditor(forceState) {
  const panel = document.getElementById('planned-date-editor');
  const wrenchBtn = document.getElementById('btn-edit-planned-date');
  if (!panel) return;

  const willShow = typeof forceState === 'boolean' ? forceState : panel.classList.contains('hidden');
  if (willShow) {
    panel.classList.remove('hidden');
    if (wrenchBtn) wrenchBtn.classList.add('bg-amber-100', 'text-amber-700', 'border-amber-300');
    const dateInput = document.getElementById('input-planned-new-date');
    if (dateInput && !dateInput.value && state.currentPlannedEvent?.date) {
      dateInput.value = state.currentPlannedEvent.date;
    }
    const nameInput = document.getElementById('input-planned-new-name');
    if (nameInput && !nameInput.value && state.currentPlannedEvent?.name) {
      nameInput.value = state.currentPlannedEvent.name;
    }
    const descInput = document.getElementById('input-planned-new-desc');
    if (descInput) {
      descInput.focus();
    }
  } else {
    panel.classList.add('hidden');
    if (wrenchBtn) wrenchBtn.classList.remove('bg-amber-100', 'text-amber-700', 'border-amber-300');
  }
}
window.togglePlannedDateEditor = togglePlannedDateEditor;

async function savePlannedEventChanges(eventId) {
  const dateInput = document.getElementById('input-planned-new-date');
  const nameInput = document.getElementById('input-planned-new-name');
  const descInput = document.getElementById('input-planned-new-desc');
  const btn = document.getElementById('btn-save-planned-date');
  const statusEl = document.getElementById('planned-date-status');
  if (!dateInput) return;

  const newDate = (dateInput.value || '').trim();
  const newName = (nameInput?.value || '').trim();
  const newDesc = descInput ? descInput.value : '';

  if (!newDate) {
    if (statusEl) {
      statusEl.textContent = '⚠️ Selecciona una fecha válida.';
      statusEl.className = 'text-[11px] font-medium text-rose-600';
      statusEl.classList.remove('hidden');
    }
    return;
  }

  const cur = state.currentPlannedEvent || {};
  const nothingChanged = (
    cur.date === newDate &&
    (cur.name || '') === newName &&
    (cur.description || '') === newDesc
  );
  if (nothingChanged) {
    if (statusEl) {
      statusEl.textContent = 'No hay cambios pendientes por guardar.';
      statusEl.className = 'text-[11px] font-medium text-amber-800';
      statusEl.classList.remove('hidden');
    }
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Guardando...';
  }
  if (statusEl) {
    statusEl.textContent = 'Sincronizando cambios con Intervals.icu...';
    statusEl.className = 'text-[11px] font-medium text-slate-600';
    statusEl.classList.remove('hidden');
  }

  try {
    const payload = {
      date: newDate,
      description: newDesc
    };
    if (newName) payload.name = newName;

    const res = await fetch(`/api/planned/${eventId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'No se pudieron guardar los cambios en Intervals.icu');
    }

    const updatedEvent = data.event || { ...cur, date: newDate, name: newName || cur.name, description: newDesc };
    // Close editor before re-rendering so modal displays the freshly updated event cleanly
    togglePlannedDateEditor(false);
    renderPlannedModalContent(updatedEvent);

    const toastEl = document.getElementById('planned-save-toast');
    if (toastEl) {
      toastEl.textContent = `✅ Guardado y sincronizado en Intervals.icu (${updatedEvent.date || newDate}).`;
      toastEl.classList.remove('hidden');
      setTimeout(() => toastEl.classList.add('hidden'), 3500);
    }

    // Refresh weekly calendar & zone totals immediately
    await loadWeek(state.weekOffset, true);
  } catch (err) {
    console.error('Error updating planned event:', err);
    if (statusEl) {
      statusEl.textContent = `❌ ${err.message || 'Error al guardar los cambios en Intervals.icu.'}`;
      statusEl.className = 'text-[11px] font-medium text-rose-600';
      statusEl.classList.remove('hidden');
    }
  } finally {
    const btnNow = document.getElementById('btn-save-planned-date');
    if (btnNow) {
      btnNow.disabled = false;
      btnNow.textContent = 'Guardar en Intervals.icu';
    }
  }
}
window.savePlannedEventChanges = savePlannedEventChanges;
window.savePlannedEventDate = savePlannedEventChanges;

function renderPlannedChatMessages(eventId, ev) {
  if (!state.plannedChatHistory) state.plannedChatHistory = {};
  if (!state.plannedChatHistory[eventId]) {
    const durMins = Math.round((ev.planned_duration_seconds || 0) / 60);
    const distStr = ev.planned_distance_meters > 0 
      ? `${(ev.planned_distance_meters / (ev.sport_type === 'swimming' ? 1 : 1000)).toFixed(1)} ${ev.sport_type === 'swimming' ? 'm' : 'km'}` 
      : '';
    state.plannedChatHistory[eventId] = [{
      role: 'assistant',
      content: `Hola Pastor. He examinado los detalles de tu sesión planificada: **${ev.name || 'Sesión'}** (${durMins > 0 ? durMins + ' min' : 'Libre'}${distStr ? `, ${distStr}` : ''}).\n\n¿Tienes alguna duda sobre los vatios o ritmos objetivo, el calentamiento, nutrición o cómo modular los intervalos según tu estado de fatiga actual?`
    }];
  }

  const container = document.getElementById('planned-chat-messages');
  if (!container) return;
  container.innerHTML = '';

  state.plannedChatHistory[eventId].forEach(msg => {
    const isUser = msg.role === 'user';
    const msgEl = document.createElement('div');
    msgEl.className = `flex gap-2.5 ${isUser ? 'justify-end' : 'justify-start'}`;
    msgEl.innerHTML = `
      ${!isUser ? `
        <div class="w-6 h-6 rounded-md bg-amber-100 border border-amber-200 flex items-center justify-center text-amber-700 shrink-0 font-bold text-[10px]">
          Coach
        </div>
      ` : ''}
      <div class="max-w-[85%] rounded-xl p-2.5 text-xs leading-relaxed ${
        isUser 
          ? 'bg-amber-500 text-white rounded-tr-none shadow-2xs' 
          : 'bg-slate-100 border border-slate-200 text-slate-800 rounded-tl-none prose prose-sm'
      }">
        ${formatCoachReport(msg.content)}
      </div>
    `;
    container.appendChild(msgEl);
  });
  container.scrollTop = container.scrollHeight;
}

function setPlannedPrompt(eventId, text) {
  const input = document.getElementById('input-planned-chat');
  if (input) {
    input.value = text;
    submitPlannedChatMessage(eventId);
  }
}
window.setPlannedPrompt = setPlannedPrompt;

async function submitPlannedChatMessage(eventId) {
  const input = document.getElementById('input-planned-chat');
  const btn = document.getElementById('btn-planned-chat-submit');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;

  input.value = '';
  if (!state.plannedChatHistory) state.plannedChatHistory = {};
  if (!state.plannedChatHistory[eventId]) state.plannedChatHistory[eventId] = [];

  state.plannedChatHistory[eventId].push({ role: 'user', content: text });
  renderPlannedChatMessages(eventId, {});

  // Append temporary loader
  const container = document.getElementById('planned-chat-messages');
  const loaderId = 'loader-planned-' + Date.now();
  if (container) {
    const loaderEl = document.createElement('div');
    loaderEl.id = loaderId;
    loaderEl.className = 'flex gap-2.5 justify-start';
    loaderEl.innerHTML = `
      <div class="w-6 h-6 rounded-md bg-amber-100 border border-amber-200 flex items-center justify-center text-amber-700 shrink-0 font-bold text-[10px]">
        Coach
      </div>
      <div class="bg-slate-100 border border-slate-200 rounded-xl rounded-tl-none p-2.5 flex items-center gap-1.5">
        <span class="w-1.5 h-1.5 rounded-full bg-amber-600 animate-bounce"></span>
        <span class="w-1.5 h-1.5 rounded-full bg-amber-600 animate-bounce" style="animation-delay: 0.15s"></span>
        <span class="w-1.5 h-1.5 rounded-full bg-amber-600 animate-bounce" style="animation-delay: 0.3s"></span>
      </div>
    `;
    container.appendChild(loaderEl);
    container.scrollTop = container.scrollHeight;
  }
  if (btn) btn.disabled = true;

  try {
    const res = await fetch(`/api/planned/${eventId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: text,
        history: state.plannedChatHistory[eventId].slice(0, -1)
      })
    });
    const data = await res.json();
    const l = document.getElementById(loaderId);
    if (l) l.remove();
    state.plannedChatHistory[eventId].push({ role: 'assistant', content: data.reply });
    renderPlannedChatMessages(eventId, {});
  } catch (err) {
    const l = document.getElementById(loaderId);
    if (l) l.remove();
    state.plannedChatHistory[eventId].push({
      role: 'assistant',
      content: 'Disculpa Pastor, ocurrió un problema al conectar con el entrenador para esta sesión planificada.'
    });
    renderPlannedChatMessages(eventId, {});
  } finally {
    if (btn) btn.disabled = false;
  }
}
window.submitPlannedChatMessage = submitPlannedChatMessage;

function closePlannedModal() {
  const modal = document.getElementById('planned-modal');
  if (modal) modal.classList.add('hidden');
}

// Editorial 30-Day Range Track + Mini Sparkline (Light Mode Adaptation)
function renderKpiRangeAndSparkline(containerId, values, color, opts = {}) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const recent = (values || []).filter(v => v !== null && v !== undefined && !isNaN(Number(v))).map(Number).slice(-30);
  if (recent.length < 2) {
    container.innerHTML = '';
    return;
  }

  const minVal = Math.min(...recent);
  const maxVal = Math.max(...recent);
  const avgVal = recent.reduce((a, b) => a + b, 0) / recent.length;
  const currVal = recent[recent.length - 1];
  const span = Math.max(maxVal - minVal, 0.01);

  const w = 180;
  const h = 44;
  const padX = 5;
  const trackY = 8;
  const sparkTop = 18;
  const sparkBottom = 40;

  const toTrackX = (v) => padX + ((v - minVal) / span) * (w - padX * 2);
  const avgX = toTrackX(avgVal);
  const currX = toTrackX(currVal);

  let optimalBandSvg = '';
  if (opts.optMin !== undefined && opts.optMax !== undefined) {
    const bStart = Math.max(padX, Math.min(w - padX, toTrackX(opts.optMin)));
    const bEnd = Math.max(padX, Math.min(w - padX, toTrackX(opts.optMax)));
    if (bEnd > bStart) {
      optimalBandSvg = `<line x1="${bStart.toFixed(1)}" y1="${trackY}" x2="${bEnd.toFixed(1)}" y2="${trackY}" stroke="rgba(16, 185, 129, 0.4)" stroke-width="3.5" stroke-linecap="round" />`;
    }
  }

  const pts = recent.map((v, i) => {
    const x = padX + (i / (recent.length - 1)) * (w - padX * 2);
    const y = sparkBottom - ((v - minVal) / span) * (sparkBottom - sparkTop);
    return { x, y };
  });

  const linePoints = pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaPoints = `${pts[0].x.toFixed(1)},${sparkBottom} ${linePoints} ${pts[pts.length - 1].x.toFixed(1)},${sparkBottom}`;
  const lastPt = pts[pts.length - 1];

  const decimals = opts.decimals !== undefined ? opts.decimals : 1;
  const tooltipTitle = `Últimos 30d • Mín: ${minVal.toFixed(decimals)} | Media: ${avgVal.toFixed(decimals)} | Máx: ${maxVal.toFixed(decimals)} | Hoy: ${currVal.toFixed(decimals)}`;

  container.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" class="w-full h-11 overflow-visible block select-none" title="${tooltipTitle}">
      <!-- 30-day low–high range bar -->
      <line x1="${padX}" y1="${trackY}" x2="${w - padX}" y2="${trackY}" stroke="#e2e8f0" stroke-width="2.5" stroke-linecap="round" />
      ${optimalBandSvg}
      <!-- 30-day average vertical tick -->
      <line x1="${avgX.toFixed(1)}" y1="${trackY - 4.2}" x2="${avgX.toFixed(1)}" y2="${trackY + 4.2}" stroke="#94a3b8" stroke-width="1.6" stroke-linecap="round" />
      <!-- Today's dot on range bar -->
      <circle cx="${currX.toFixed(1)}" cy="${trackY}" r="3.6" fill="${color}" stroke="#ffffff" stroke-width="1.6" />

      <!-- Mini 30-day sparkline -->
      <polygon points="${areaPoints}" fill="${color}" fill-opacity="0.09" />
      <polyline points="${linePoints}" fill="none" stroke="${color}" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" />
      <circle cx="${lastPt.x.toFixed(1)}" cy="${lastPt.y.toFixed(1)}" r="2.7" fill="${color}" stroke="#ffffff" stroke-width="1.4" />
    </svg>
  `;

  return { avgVal, currVal, diff: currVal - avgVal };
}

// Page 2: PMC and Chatbot
async function loadPMC(days, forceRefresh = false) {
  state.pmcDays = days;
  try {
    const url = `/api/pmc?days=${days}` + (forceRefresh ? '&refresh=true' : '');
    const res = await fetch(url);
    const data = await res.json();
    state.pmcData = data;

    const series = Array.isArray(data.series) ? data.series : [];
    const ctlArr = series.map(d => d.ctl);
    const atlArr = series.map(d => d.atl);
    const tsbArr = series.map(d => d.tsb);
    const acwrArr = series.map(d => (d.ctl > 0 ? +(d.atl / d.ctl).toFixed(2) : null));

    // Update Form Status Cards + 30-day Range Bar & Sparkline
    const ctlValEl = document.getElementById('pmc-ctl-val');
    if (ctlValEl) ctlValEl.textContent = data.current_ctl;
    const ctlStats = renderKpiRangeAndSparkline('pmc-ctl-viz', ctlArr, '#0284c7', { decimals: 1 });
    const ctlDeltaEl = document.getElementById('pmc-ctl-delta');
    if (ctlDeltaEl && ctlStats) {
      const d = ctlStats.diff;
      const arrow = d >= 0 ? '↑' : '↓';
      ctlDeltaEl.className = `text-[10.5px] font-mono font-medium ${d >= 0 ? 'text-emerald-600' : 'text-amber-600'}`;
      ctlDeltaEl.textContent = `${arrow}${Math.abs(d).toFixed(1)} vs 30d`;
    }

    const atlValEl = document.getElementById('pmc-atl-val');
    if (atlValEl) atlValEl.textContent = data.current_atl;
    const atlStats = renderKpiRangeAndSparkline('pmc-atl-viz', atlArr, '#ec4899', { decimals: 1 });
    const atlDeltaEl = document.getElementById('pmc-atl-delta');
    if (atlDeltaEl && atlStats) {
      const d = atlStats.diff;
      const arrow = d >= 0 ? '↑' : '↓';
      atlDeltaEl.className = `text-[10.5px] font-mono font-medium ${d > 6 ? 'text-amber-600' : 'text-slate-500'}`;
      atlDeltaEl.textContent = `${arrow}${Math.abs(d).toFixed(1)} vs 30d`;
    }

    const tsbEl = document.getElementById('pmc-tsb-val');
    const tsbPill = document.getElementById('pmc-tsb-pill');
    const zone = window.getTSBZone ? window.getTSBZone(data.current_tsb) : null;
    const tsbColor = zone ? zone.color : (data.current_tsb >= 0 ? '#10b981' : '#f59e0b');
    if (tsbEl) {
      const sign = data.current_tsb > 0 ? '+' : '';
      tsbEl.textContent = sign + data.current_tsb;
      tsbEl.style.color = tsbColor;
      tsbEl.className = 'text-2xl font-bold font-mono tracking-tight';
      tsbEl.title = zone ? `Zona TSB: ${zone.name}` : '';
    }
    if (tsbPill && zone) {
      tsbPill.textContent = zone.name;
      tsbPill.style.backgroundColor = `${zone.color}18`;
      tsbPill.style.color = zone.color;
      tsbPill.style.border = `1px solid ${zone.color}38`;
    }
    renderKpiRangeAndSparkline('pmc-tsb-viz', tsbArr, tsbColor, { decimals: 1, optMin: -10, optMax: 25 });

    const acwrVal = Number(data.acwr);
    const acwrEl = document.getElementById('pmc-acwr-val');
    if (acwrEl) acwrEl.textContent = data.acwr;
    const acwrPill = document.getElementById('pmc-acwr-pill');
    let acwrColor = '#059669';
    if (acwrPill && !isNaN(acwrVal)) {
      if (acwrVal >= 0.8 && acwrVal <= 1.3) {
        acwrColor = '#059669';
        acwrPill.textContent = 'Óptimo';
        acwrPill.className = 'px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200/70';
      } else if (acwrVal < 0.8) {
        acwrColor = '#0284c7';
        acwrPill.textContent = 'Carga Baja';
        acwrPill.className = 'px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-sky-50 text-[#0284c7] border border-sky-200/70';
      } else if (acwrVal <= 1.5) {
        acwrColor = '#d97706';
        acwrPill.textContent = 'Precaución';
        acwrPill.className = 'px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-amber-50 text-amber-700 border border-amber-200/70';
      } else {
        acwrColor = '#e11d48';
        acwrPill.textContent = 'Alto Riesgo';
        acwrPill.className = 'px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-rose-50 text-rose-700 border border-rose-200/70';
      }
    }
    renderKpiRangeAndSparkline('pmc-acwr-viz', acwrArr, acwrColor, { decimals: 2, optMin: 0.8, optMax: 1.3 });

    // Render Canvas
    renderPMCChart('pmcChart', series);

    // Also load weekly volume chart (last 10 weeks)
    loadWeeklyVolume(forceRefresh);
  } catch (err) {
    console.error('Error loading PMC:', err);
  }
}

async function loadWeeklyVolume(forceRefresh = false) {
  try {
    const res = await fetch('/api/volume/history?weeks=10' + (forceRefresh ? '&refresh=true' : ''));
    const data = await res.json();
    state.volumeHistoryData = data;
    if (window.renderWeeklyVolumeChart) {
      window.renderWeeklyVolumeChart('weeklyVolumeChart', data);
    }
  } catch (err) {
    console.error('Error loading weekly volume:', err);
  }
}

async function loadHealthLoadHistory(days = 90, forceRefresh = false) {
  state.healthDays = days;
  try {
    const url = `/api/health-load/history?days=${days}` + (forceRefresh ? '&refresh=true' : '');
    const res = await fetch(url);
    const data = await res.json();
    state.healthLoadData = data;

    if (window.renderHealthLoadChart && data.series) {
      window.renderHealthLoadChart('healthLoadChart', data.series);
    }
    if (data.series) {
      renderHealthBiomarkerCards(data.series, data.semaphore);
    }
    if (data.semaphore) {
      renderHealthSemaphore(data.semaphore);
    }
  } catch (err) {
    console.error('Error loading health & load history:', err);
  }
}

function renderHealthBiomarkerCards(series, sem) {
  const container = document.getElementById('health-kpi-cards');
  if (!container || !Array.isArray(series) || series.length === 0) return;

  const recent14 = series.slice(-14);
  const recent30 = series.slice(-30);
  const m = (sem && sem.metrics) || {};

  // Helper: Fitbit-style connected node line over optional green normal band (Image 1 & 3 light editorial style)
  const buildNodeLineSvg = (points, color, bandLow = null, bandHigh = null, alertFn = null) => {
    const validPts = points.map((p, idx) => ({ idx, val: p.val, lbl: p.lbl })).filter(p => p.val !== null && p.val !== undefined && !isNaN(p.val));
    if (validPts.length < 2) return '';
    const vals = validPts.map(p => Number(p.val));
    let minV = Math.min(...vals);
    let maxV = Math.max(...vals);
    if (bandLow !== null && !isNaN(bandLow)) minV = Math.min(minV, bandLow);
    if (bandHigh !== null && !isNaN(bandHigh)) maxV = Math.max(maxV, bandHigh);
    const pad = Math.max((maxV - minV) * 0.18, 2);
    minV -= pad;
    maxV += pad;
    const span = Math.max(maxV - minV, 1);

    const w = 180;
    const h = 44;
    const padX = 7;
    const topY = 5;
    const botY = 39;
    const toX = (i) => padX + (i / Math.max(1, points.length - 1)) * (w - padX * 2);
    const toY = (v) => botY - ((v - minV) / span) * (botY - topY);

    let bandSvg = '';
    if (bandLow !== null && bandHigh !== null && bandHigh > bandLow) {
      const y1 = toY(bandHigh);
      const y2 = toY(bandLow);
      bandSvg = `<rect x="${padX - 3}" y="${y1.toFixed(1)}" width="${w - (padX - 3) * 2}" height="${Math.max(2, y2 - y1).toFixed(1)}" rx="4" fill="rgba(16, 185, 129, 0.13)" />`;
    }

    const mapped = validPts.map(p => ({ x: toX(p.idx), y: toY(Number(p.val)), val: Number(p.val) }));
    const polyPts = mapped.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const dotsSvg = mapped.map((p, i) => {
      const isAlert = alertFn ? alertFn(p.val) : false;
      const isLast = i === mapped.length - 1;
      const dotColor = isAlert ? '#ef4444' : color;
      const r = isLast ? 3.5 : 2.3;
      return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r}" fill="${dotColor}" stroke="#ffffff" stroke-width="1.3" />`;
    }).join('');

    return `
      <svg viewBox="0 0 ${w} ${h}" class="w-full h-11 overflow-visible block select-none">
        ${bandSvg}
        <polyline points="${polyPts}" fill="none" stroke="${color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
        ${dotsSvg}
      </svg>
    `;
  };

  // Helper: Image-2 borderless top-rounded mini bars (for Sleep & Daily TSS)
  const buildMiniBarsSvg = (items, defaultColor, refLineVal = null) => {
    if (!items || items.length === 0) return '';
    const maxV = Math.max(...items.map(i => Number(i.val) || 0), refLineVal || 1, 1);
    const w = 180;
    const h = 44;
    const topY = 4;
    const botY = 40;
    const slotW = w / items.length;
    const barW = Math.max(4, slotW * 0.66);

    let refSvg = '';
    if (refLineVal && refLineVal > 0) {
      const ry = botY - (refLineVal / maxV) * (botY - topY);
      refSvg = `<line x1="0" y1="${ry.toFixed(1)}" x2="${w}" y2="${ry.toFixed(1)}" stroke="#cbd5e1" stroke-dasharray="2,3" stroke-width="0.9" />`;
    }

    const bars = items.map((it, idx) => {
      const val = Number(it.val) || 0;
      const bh = val > 0 ? Math.max(3, (val / maxV) * (botY - topY)) : 2;
      const x = idx * slotW + (slotW - barW) / 2;
      const y = botY - bh;
      const fill = val > 0 ? (it.color || defaultColor) : '#e2e8f0';
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2.5" fill="${fill}" fill-opacity="${val > 0 ? '0.9' : '0.6'}" />`;
    }).join('');

    return `
      <svg viewBox="0 0 ${w} ${h}" class="w-full h-11 overflow-visible block select-none">
        ${refSvg}
        ${bars}
      </svg>
    `;
  };

  // 1. VFC (HRV)
  const hrvPts = recent14.map(d => ({ val: d.hrv, lbl: d.date }));
  const latestHrvDay = [...series].reverse().find(d => d.hrv !== null && d.hrv !== undefined);
  const hrvVal = m.hrv_current ?? (latestHrvDay ? Math.round(latestHrvDay.hrv) : null);
  const hrvLow = m.hrv_baseline_low ?? (latestHrvDay ? latestHrvDay.hrv_baseline_low : null);
  const hrvHigh = m.hrv_baseline_high ?? (latestHrvDay ? latestHrvDay.hrv_baseline_high : null);
  const hrvInRange = hrvVal !== null && hrvLow !== null && hrvHigh !== null && hrvVal >= hrvLow && hrvVal <= hrvHigh;
  const hrvPill = hrvVal === null
    ? `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-slate-100 text-slate-500">--</span>`
    : (hrvInRange
        ? `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200/70">En rango</span>`
        : `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-amber-50 text-amber-700 border border-amber-200/70">${hrvVal < hrvLow ? 'Bajo rango' : 'Alta'}</span>`);
  const hrvSvg = buildNodeLineSvg(hrvPts, '#0284c7', hrvLow, hrvHigh, v => hrvLow !== null && v < hrvLow);

  // 2. FC Reposo (RHR)
  const rhrPts = recent14.map(d => ({ val: d.rhr, lbl: d.date }));
  const latestRhrDay = [...series].reverse().find(d => d.rhr !== null && d.rhr !== undefined);
  const rhrVal = m.rhr_current ?? (latestRhrDay ? latestRhrDay.rhr : null);
  const rhrBase = m.rhr_baseline ?? null;
  const rhrDelta = m.rhr_delta ?? (rhrVal !== null && rhrBase !== null ? rhrVal - rhrBase : 0);
  const rhrDeltaStr = rhrVal !== null && rhrBase !== null ? `${rhrDelta > 0 ? '+' : ''}${rhrDelta} vs ${rhrBase}` : '';
  const rhrPill = rhrDelta >= 5
    ? `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-rose-50 text-rose-700 border border-rose-200/70">Elevada</span>`
    : (rhrDelta >= 2
        ? `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-amber-50 text-amber-700 border border-amber-200/70">+${rhrDelta} ppm</span>`
        : `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200/70">En rango</span>`);
  const rhrSvg = buildNodeLineSvg(rhrPts, '#ef4444', rhrBase ? rhrBase - 2 : null, rhrBase ? rhrBase + 2 : null, v => rhrBase && v >= rhrBase + 3);

  // 3. Sueño (Sleep)
  const sleepItems = recent14.map(d => ({
    val: d.sleep_hours || 0,
    color: d.sleep_hours && d.sleep_hours < 6.5 ? '#f59e0b' : '#6366f1'
  }));
  const validSleep30 = recent30.map(d => d.sleep_hours).filter(v => v !== null && v !== undefined && v > 0);
  const sleepAvg30 = validSleep30.length ? (validSleep30.reduce((a, b) => a + b, 0) / validSleep30.length) : null;
  const latestSleep = m.latest_sleep_hours ?? (validSleep30.length ? validSleep30[validSleep30.length - 1] : null);
  const sleepPill = latestSleep === null
    ? `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-slate-100 text-slate-500">--</span>`
    : (latestSleep >= 7.0
        ? `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200/70">Óptimo</span>`
        : `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-amber-50 text-amber-700 border border-amber-200/70">Justo</span>`);
  const sleepSvg = buildMiniBarsSvg(sleepItems, '#6366f1', 7.5);

  // 4. Carga Diaria (TSS 48h & 7d)
  const zoneColorMap = { Z1: '#009e80', Z2: '#009e00', Z3: '#ffcb0e', Z4: '#ff7f0e', Z5: '#dd0447', Z6: '#6633cc', Z7: '#504861', strength: '#111827' };
  const tssItems = recent14.map(d => {
    let domColor = '#0284c7';
    if (d.tss_zones && typeof d.tss_zones === 'object') {
      let bestK = null, bestV = 0;
      Object.entries(d.tss_zones).forEach(([k, v]) => {
        if (v > bestV) { bestV = v; bestK = k; }
      });
      if (bestK && zoneColorMap[bestK]) domColor = zoneColorMap[bestK];
    }
    return { val: d.total_tss || 0, color: domColor };
  });
  const tss48 = m.tss_48h ?? 0;
  const tss7d = m.tss_7d ?? 0;
  const tssPill = tss48 >= 220
    ? `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-amber-50 text-amber-700 border border-amber-200/70">Carga Alta</span>`
    : `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-semibold bg-sky-50 text-[#0284c7] border border-sky-200/70">7d: ${tss7d}</span>`;
  const tssSvg = buildMiniBarsSvg(tssItems, '#0284c7', null);

  container.innerHTML = `
    <div class="p-3.5 rounded-2xl bg-slate-50/65 border border-slate-200/75 flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500 mb-1">
          <span>VFC Nocturna</span>
          ${hrvPill}
        </div>
        <div class="flex items-baseline gap-1.5">
          <span class="text-xl font-bold font-mono tracking-tight text-slate-900">${hrvVal !== null ? hrvVal : '--'} <span class="text-xs font-normal text-slate-400">ms</span></span>
        </div>
      </div>
      <div class="mt-2">${hrvSvg}</div>
      <span class="text-[10px] font-mono text-slate-400 mt-1">Rango Garmin: ${hrvLow ?? '--'}–${hrvHigh ?? '--'} ms</span>
    </div>

    <div class="p-3.5 rounded-2xl bg-slate-50/65 border border-slate-200/75 flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500 mb-1">
          <span>FC en Reposo</span>
          ${rhrPill}
        </div>
        <div class="flex items-baseline gap-1.5">
          <span class="text-xl font-bold font-mono tracking-tight text-slate-900">${rhrVal !== null ? rhrVal : '--'} <span class="text-xs font-normal text-slate-400">ppm</span></span>
          ${rhrDeltaStr ? `<span class="text-[10px] font-mono ${rhrDelta >= 2 ? 'text-amber-600' : 'text-slate-400'}">${rhrDeltaStr}</span>` : ''}
        </div>
      </div>
      <div class="mt-2">${rhrSvg}</div>
      <span class="text-[10px] font-mono text-slate-400 mt-1">Últimos 14 días • Base ${rhrBase ?? '--'} ppm</span>
    </div>

    <div class="p-3.5 rounded-2xl bg-slate-50/65 border border-slate-200/75 flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500 mb-1">
          <span>Sueño</span>
          ${sleepPill}
        </div>
        <div class="flex items-baseline gap-1.5">
          <span class="text-xl font-bold font-mono tracking-tight text-slate-900">${latestSleep !== null ? latestSleep.toFixed(1) : '--'} <span class="text-xs font-normal text-slate-400">h</span></span>
          ${sleepAvg30 !== null ? `<span class="text-[10px] font-mono text-slate-400">med ${sleepAvg30.toFixed(1)}h</span>` : ''}
        </div>
      </div>
      <div class="mt-2">${sleepSvg}</div>
      <span class="text-[10px] font-mono text-slate-400 mt-1">Últimos 14 días (ref. 7.5 h)</span>
    </div>

    <div class="p-3.5 rounded-2xl bg-slate-50/65 border border-slate-200/75 flex flex-col justify-between">
      <div>
        <div class="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500 mb-1">
          <span>Carga 48h</span>
          ${tssPill}
        </div>
        <div class="flex items-baseline gap-1.5">
          <span class="text-xl font-bold font-mono tracking-tight text-slate-900">${tss48} <span class="text-xs font-normal text-slate-400">TSS</span></span>
        </div>
      </div>
      <div class="mt-2">${tssSvg}</div>
      <span class="text-[10px] font-mono text-slate-400 mt-1">Últimos 14d por zona dominante</span>
    </div>
  `;
}

function renderHealthSemaphore(sem) {
  const container = document.getElementById('health-semaphore-container');
  if (!container || !sem) return;

  const isGreen = sem.color === 'green';
  const isYellow = sem.color === 'yellow';
  const isRed = sem.color === 'red';
  const m = sem.metrics || {};
  const t = sem.triggers || {};

  const bannerStyle = isRed
    ? 'bg-rose-50 border-rose-300 text-rose-900'
    : (isYellow
        ? 'bg-amber-50 border-amber-300 text-amber-900'
        : 'bg-emerald-50 border-emerald-300 text-emerald-900');

  const deltaSign = (m.rhr_delta || 0) > 0 ? '+' : '';

  container.innerHTML = `
    <!-- Active Traffic Light Banner -->
    <div class="p-4 rounded-xl border ${bannerStyle} shadow-2xs mb-4">
      <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div class="flex items-center gap-4">
          <!-- Traffic Light Housing (Semáforo Visual) -->
          <div class="flex items-center gap-2 px-3 py-2 rounded-full bg-slate-900 border border-slate-700 shadow-inner shrink-0">
            <span class="w-4 h-4 rounded-full transition-all ${isRed ? 'bg-rose-500 shadow-[0_0_12px_#f43f5e] scale-110 ring-2 ring-rose-300' : 'bg-rose-950/60 opacity-35'}" title="Rojo: Riesgo sobreentrenamiento"></span>
            <span class="w-4 h-4 rounded-full transition-all ${isYellow ? 'bg-amber-400 shadow-[0_0_12px_#fbbf24] scale-110 ring-2 ring-amber-200' : 'bg-amber-950/60 opacity-35'}" title="Amarillo: Fatiga aguda"></span>
            <span class="w-4 h-4 rounded-full transition-all ${isGreen ? 'bg-emerald-400 shadow-[0_0_12px_#34d399] scale-110 ring-2 ring-emerald-200' : 'bg-emerald-950/60 opacity-35'}" title="Verde: Estado óptimo"></span>
          </div>

          <div>
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded bg-white/80 border border-current/20 font-bold">
                Semáforo de Estado Actual
              </span>
              <h4 class="text-sm sm:text-base font-bold">${sem.label}</h4>
            </div>
            <p class="text-xs mt-1 font-medium opacity-90">${sem.recommendation}</p>
          </div>
        </div>

        <!-- Live Biomarker Snapshot Pills -->
        <div class="flex flex-wrap items-center gap-2 text-[11px] font-mono">
          <div class="px-2.5 py-1 rounded-lg bg-white/90 border border-slate-200 text-slate-800 shadow-2xs">
            <span class="text-slate-500">TSS 48h:</span> <strong>${m.tss_48h ?? '--'}</strong>
          </div>
          <div class="px-2.5 py-1 rounded-lg bg-white/90 border border-slate-200 text-slate-800 shadow-2xs">
            <span class="text-slate-500">VFC:</span> <strong class="text-[#0284c7]">${m.hrv_current ?? '--'} ms</strong> <span class="text-[10px] text-emerald-700">(${m.hrv_baseline_low}-${m.hrv_baseline_high})</span>
          </div>
          <div class="px-2.5 py-1 rounded-lg bg-white/90 border border-slate-200 text-slate-800 shadow-2xs">
            <span class="text-slate-500">FCR:</span> <strong class="text-rose-600">${m.rhr_current ?? '--'} ppm</strong> <span class="text-[10px] text-slate-500">(${deltaSign}${m.rhr_delta ?? 0} vs base ${m.rhr_baseline})</span>
          </div>
          <div class="px-2.5 py-1 rounded-lg bg-white/90 border border-slate-200 text-slate-800 shadow-2xs">
            <span class="text-slate-500">Sueño:</span> <strong class="text-indigo-600">${m.latest_sleep_hours ? m.latest_sleep_hours.toFixed(1) + 'h' : '--'}</strong>
          </div>
        </div>
      </div>
    </div>

    <!-- Reference Criteria Grid: Amarillo vs Rojo -->
    <div class="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
      <!-- AMARILLO CRITERIA CARD -->
      <div class="p-4 rounded-xl border ${isYellow ? 'bg-amber-50/90 border-amber-400 ring-1 ring-amber-400/50' : 'bg-amber-50/30 border-amber-200/80'}">
        <div class="flex items-center justify-between pb-2 mb-2.5 border-b border-amber-200/80">
          <div class="flex items-center gap-2">
            <span class="w-3 h-3 rounded-full bg-amber-400 shadow-xs"></span>
            <h5 class="font-bold text-amber-950 uppercase tracking-wide text-xs">Amarillo • Fatiga Aguda</h5>
          </div>
          <span class="text-[10px] font-mono px-2 py-0.5 rounded ${isYellow ? 'bg-amber-200 text-amber-950 font-bold' : 'bg-white text-amber-800 border border-amber-200'}">
            ${isYellow ? '● Estado Activo' : 'Criterios de Control'}
          </span>
        </div>
        <ul class="space-y-1.5 text-slate-700 mb-3">
          <li class="flex items-start gap-2">
            <span class="${t.yellow_tss_48h ? 'text-amber-600 font-bold' : 'text-slate-400'}">${t.yellow_tss_48h ? '⚠' : '•'}</span>
            <span class="${t.yellow_tss_48h ? 'font-semibold text-amber-950' : ''}">TSS alto últimas 48h <span class="text-[10px] font-mono text-slate-500">(Actual: ${m.tss_48h ?? 0} TSS)</span></span>
          </li>
          <li class="flex items-start gap-2">
            <span class="${t.yellow_hrv ? 'text-amber-600 font-bold' : 'text-slate-400'}">${t.yellow_hrv ? '⚠' : '•'}</span>
            <span class="${t.yellow_hrv ? 'font-semibold text-amber-950' : ''}">VFC cae por debajo del rango normal durante 2 días seguidos o sube de forma anormalmente alta <span class="text-[10px] font-mono text-slate-500">(${m.hrv_current ?? '--'} ms vs ${m.hrv_baseline_low}-${m.hrv_baseline_high} ms)</span></span>
          </li>
          <li class="flex items-start gap-2">
            <span class="${t.yellow_rhr ? 'text-amber-600 font-bold' : 'text-slate-400'}">${t.yellow_rhr ? '⚠' : '•'}</span>
            <span class="${t.yellow_rhr ? 'font-semibold text-amber-950' : ''}">FCR sube +2 o +4 sobre la base <span class="text-[10px] font-mono text-slate-500">(${deltaSign}${m.rhr_delta ?? 0} ppm sobre ${m.rhr_baseline} ppm)</span></span>
          </li>
        </ul>
        <div class="p-2.5 rounded-lg bg-amber-100/70 border border-amber-200 text-amber-950 font-semibold text-[11px]">
          Pauta: Fatiga aguda, modular carga y sustituir intensidad por rodajes.
        </div>
      </div>

      <!-- ROJO CRITERIA CARD -->
      <div class="p-4 rounded-xl border ${isRed ? 'bg-rose-50/90 border-rose-400 ring-1 ring-rose-400/50' : 'bg-rose-50/30 border-rose-200/80'}">
        <div class="flex items-center justify-between pb-2 mb-2.5 border-b border-rose-200/80">
          <div class="flex items-center gap-2">
            <span class="w-3 h-3 rounded-full bg-rose-500 shadow-xs"></span>
            <h5 class="font-bold text-rose-950 uppercase tracking-wide text-xs">Rojo • Riesgo Sobreentrenamiento / Enfermedad</h5>
          </div>
          <span class="text-[10px] font-mono px-2 py-0.5 rounded ${isRed ? 'bg-rose-200 text-rose-950 font-bold' : 'bg-white text-rose-800 border border-rose-200'}">
            ${isRed ? '● Estado Activo' : 'Criterios de Alerta'}
          </span>
        </div>
        <ul class="space-y-1.5 text-slate-700 mb-3">
          <li class="flex items-start gap-2">
            <span class="${t.red_tss_accum ? 'text-rose-600 font-bold' : 'text-slate-400'}">${t.red_tss_accum ? '🚨' : '•'}</span>
            <span class="${t.red_tss_accum ? 'font-semibold text-rose-950' : ''}">TSS alto acumulado <span class="text-[10px] font-mono text-slate-500">(7d: ${m.tss_7d ?? 0} TSS • TSB: ${m.tsb ?? 0})</span></span>
          </li>
          <li class="flex items-start gap-2">
            <span class="${t.red_hrv ? 'text-rose-600 font-bold' : 'text-slate-400'}">${t.red_hrv ? '🚨' : '•'}</span>
            <span class="${t.red_hrv ? 'font-semibold text-rose-950' : ''}">VFC caída brusca y sostenida durante más de 3 días por debajo del rango habitual <span class="text-[10px] font-mono text-slate-500">(${m.consecutive_low_hrv_days ?? 0} días seguidos bajo rango)</span></span>
          </li>
          <li class="flex items-start gap-2">
            <span class="${t.red_rhr ? 'text-rose-600 font-bold' : 'text-slate-400'}">${t.red_rhr ? '🚨' : '•'}</span>
            <span class="${t.red_rhr ? 'font-semibold text-rose-950' : ''}">FCR sube de forma persistente +5 sobre la base <span class="text-[10px] font-mono text-slate-500">(${deltaSign}${m.rhr_delta ?? 0} ppm vs base)</span></span>
          </li>
        </ul>
        <div class="p-2.5 rounded-lg bg-rose-100/70 border border-rose-200 text-rose-950 font-semibold text-[11px]">
          Pauta: Riesgo de sobreentrenamiento o incubación de enfermedad. Descanso o movilidad 24-48h.
        </div>
      </div>
    </div>
  `;
}

// Page 3: Pruebas (Tests & Competiciones)
async function loadTestsPage(forceRefresh = false) {
  try {
    if (!state.testsData || forceRefresh) {
      const resTests = await fetch('/api/seasons/tests?t=' + Date.now(), { cache: 'no-store' });
      state.testsData = await resTests.json();
    }
    if (!state.competitionsData || forceRefresh) {
      const resComps = await fetch('/api/seasons/competitions?t=' + Date.now(), { cache: 'no-store' });
      state.competitionsData = await resComps.json();
    }

    setupSeasonControls();
    renderSeasonView(state.selectedSeason);
  } catch (err) {
    console.error('Error loading tests page:', err);
  }
}

function setupSeasonControls() {
  const select = document.getElementById('season-select');
  const btnPrev = document.getElementById('btn-prev-season');
  const btnNext = document.getElementById('btn-next-season');
  if (!select) return;

  const seasons = (state.testsData && state.testsData.seasons) || [
    "Temporada 2027 (Actual)",
    "Temporada 2026",
    "Temporada 2025",
    "Temporada 2024",
    "Temporada 2023",
    "Temporada 2022"
  ];

  select.value = state.selectedSeason;
  select.onchange = (e) => {
    state.selectedSeason = e.target.value;
    renderSeasonView(state.selectedSeason);
  };

  if (btnPrev) {
    btnPrev.onclick = () => {
      const currIdx = seasons.indexOf(state.selectedSeason);
      if (currIdx < seasons.length - 1) {
        state.selectedSeason = seasons[currIdx + 1];
        select.value = state.selectedSeason;
        renderSeasonView(state.selectedSeason);
      }
    };
  }

  if (btnNext) {
    btnNext.onclick = () => {
      const currIdx = seasons.indexOf(state.selectedSeason);
      if (currIdx > 0) {
        state.selectedSeason = seasons[currIdx - 1];
        select.value = state.selectedSeason;
        renderSeasonView(state.selectedSeason);
      }
    };
  }
}

function renderSeasonView(seasonKey) {
  const seasons = (state.testsData && state.testsData.seasons) || [];
  const currIdx = seasons.indexOf(seasonKey);
  const btnPrev = document.getElementById('btn-prev-season');
  const btnNext = document.getElementById('btn-next-season');
  if (btnPrev) btnPrev.disabled = (currIdx >= seasons.length - 1);
  if (btnNext) btnNext.disabled = (currIdx <= 0);

  const titleEl = document.getElementById('season-title-display');
  const badgeEl = document.getElementById('season-badge-display');
  const subtitleEl = document.getElementById('tests-subtitle-display');
  if (titleEl) titleEl.textContent = seasonKey;

  const isCurrent = seasonKey.includes('Actual') || seasonKey.includes('2027');
  if (badgeEl) {
    if (isCurrent) {
      badgeEl.className = 'px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200';
      badgeEl.textContent = 'En Curso';
    } else {
      badgeEl.className = 'px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700 border border-slate-200';
      badgeEl.textContent = 'Finalizada';
    }
  }

  if (subtitleEl) {
    subtitleEl.textContent = isCurrent 
      ? 'Control fisiológico de la temporada actual por periodos (inicial, base1, base2).'
      : 'Los 3 mejores valores registrados en Intervals.icu en Ciclismo y Carrera a pie.';
  }

  renderTestsSection(seasonKey);
  renderCompetitionsSection(seasonKey);
}

function renderTestsSection(seasonKey) {
  const container = document.getElementById('tests-tables-container');
  if (!container) return;

  const allTests = (state.testsData && state.testsData.tests) || {};
  const seasonTests = allTests[seasonKey] || allTests['Temporada 2027 (Actual)'] || {};
  const isCurrent = seasonTests.is_current !== false && (seasonKey.includes('Actual') || seasonKey.includes('2027'));

  const swim = seasonTests.swimming || {};
  const bike = seasonTests.cycling || seasonTests.cycling_bests || {};
  const run = seasonTests.running || seasonTests.running_bests || {};

  const swimSectionHtml = (swim.rows && swim.rows.length > 0) ? `
    <!-- 1. NATACIÓN -->
    <div class="space-y-3">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          ${getSportBadge('swimming', 'md')}
          <h4 class="text-xs sm:text-sm font-bold text-slate-900">Natación • Tests de Control 400m y 200m</h4>
        </div>
        <span class="text-[11px] font-mono text-slate-500">CSS Referencia: 1:29.0/100m</span>
      </div>

      <div class="overflow-x-auto rounded-xl border border-slate-200">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-700 font-semibold border-b border-slate-200 text-[11px]">
            <tr>
              <th class="px-3.5 py-2.5">Periodo</th>
              <th class="px-3.5 py-2.5">Fecha</th>
              <th class="px-3.5 py-2.5">Distancia</th>
              <th class="px-3.5 py-2.5">Tiempo Total</th>
              <th class="px-3.5 py-2.5">Tiempos de cada 100m</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-200 text-slate-800">
            ${(swim.rows || []).map(r => `
              <tr class="hover:bg-slate-50/80 transition-colors">
                <td class="px-3.5 py-2.5 font-semibold">
                  <span class="px-2 py-0.5 rounded text-[10px] font-semibold ${r.periodo === 'inicial' ? 'bg-amber-100 text-amber-800 border border-amber-200' : (r.periodo === 'base2' ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' : 'bg-sky-100 text-[#0284c7] border border-sky-200')}">
                    ${r.periodo}
                  </span>
                </td>
                <td class="px-3.5 py-2.5 font-mono text-slate-600">${r.fecha}</td>
                <td class="px-3.5 py-2.5 font-bold text-slate-900">${r.distancia}</td>
                <td class="px-3.5 py-2.5 font-mono font-bold text-sky-600 text-sm">${r.tiempo_total}</td>
                <td class="px-3.5 py-2.5 font-mono text-slate-700 text-[11px]">${r.splits_100m}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  ` : '';

  const html = `
    ${swimSectionHtml}

    <!-- 2. CICLISMO -->
    <div class="space-y-3 ${swimSectionHtml ? 'pt-2' : ''}">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          ${getSportBadge('cycling', 'md')}
          <h4 class="text-xs sm:text-sm font-bold text-slate-900">${isCurrent ? "Ciclismo • Test de Potencia Aeróbica Máxima (PAM 5')" : "Ciclismo • 3 Mejores Valores (5', 10' y 20')"}</h4>
        </div>
        <span class="text-[11px] font-mono text-slate-500">${isCurrent ? 'FTP: 348 W' : 'Datos de la actividad (Intervals.icu)'}</span>
      </div>

      <div class="overflow-x-auto rounded-xl border border-slate-200">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-700 font-semibold border-b border-slate-200 text-[11px]">
            <tr>
              <th class="px-3.5 py-2.5">Periodo</th>
              <th class="px-3.5 py-2.5">Fecha</th>
              <th class="px-3.5 py-2.5">Tiempo</th>
              <th class="px-3.5 py-2.5">Potencia Media</th>
              <th class="px-3.5 py-2.5">FC Media</th>
              <th class="px-3.5 py-2.5">FC Máx</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-200 text-slate-800">
            ${(bike.rows || []).map(r => `
              <tr class="hover:bg-slate-50/80 transition-colors">
                <td class="px-3.5 py-2.5 font-semibold">
                  <span class="px-2 py-0.5 rounded text-[10px] font-semibold ${r.periodo === 'inicial' ? 'bg-amber-100 text-amber-800 border border-amber-200' : (r.periodo === 'base2' ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' : 'bg-sky-100 text-[#0284c7] border border-sky-200')}">
                    ${r.periodo || r.duracion || '-'}
                  </span>
                </td>
                <td class="px-3.5 py-2.5 font-mono text-slate-600">${r.fecha || '-'}</td>
                <td class="px-3.5 py-2.5 font-bold text-slate-900">${r.tiempo || r.duracion || '-'}</td>
                <td class="px-3.5 py-2.5 font-mono font-bold text-amber-600 text-sm">${r.potencia_media || r.potencia || '-'}</td>
                <td class="px-3.5 py-2.5 font-mono text-rose-600 font-semibold">${r.fc_media || '-'}</td>
                <td class="px-3.5 py-2.5 font-mono text-rose-700 font-bold">${r.fc_max || '-'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <!-- 3. CARRERA A PIE -->
    <div class="space-y-3 pt-2">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          ${getSportBadge('running', 'md')}
          <h4 class="text-xs sm:text-sm font-bold text-slate-900">${isCurrent ? 'Carrera a Pie • Test 5k' : 'Carrera a Pie • 3 Mejores Ritmos (5k, 10k y 21k)'}</h4>
        </div>
        <span class="text-[11px] font-mono text-slate-500">${isCurrent ? 'Ritmo Umbral: 3:40 min/km' : 'Datos de la actividad (Intervals.icu)'}</span>
      </div>

      <div class="overflow-x-auto rounded-xl border border-slate-200">
        <table class="w-full text-left text-xs">
          <thead class="bg-slate-50 text-slate-700 font-semibold border-b border-slate-200 text-[11px]">
            <tr>
              <th class="px-3.5 py-2.5">Periodo</th>
              <th class="px-3.5 py-2.5">Fecha</th>
              <th class="px-3.5 py-2.5">Distancia</th>
              <th class="px-3.5 py-2.5">Desnivel Positivo</th>
              <th class="px-3.5 py-2.5">Tiempo</th>
              <th class="px-3.5 py-2.5">Ritmo</th>
              <th class="px-3.5 py-2.5">FC Media</th>
              <th class="px-3.5 py-2.5">FC Máx</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-200 text-slate-800">
            ${(run.rows || []).map(r => `
              <tr class="hover:bg-slate-50/80 transition-colors">
                <td class="px-3.5 py-2.5 font-semibold">
                  <span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-sky-100 text-[#0284c7] border border-sky-200">
                    ${r.periodo || r.actividad || r.distancia || '-'}
                  </span>
                </td>
                <td class="px-3.5 py-2.5 font-mono text-slate-600">${r.fecha || '-'}</td>
                <td class="px-3.5 py-2.5 font-bold text-slate-900">${r.distancia || '-'}</td>
                <td class="px-3.5 py-2.5 font-mono text-slate-600">${r.desnivel_pos || '-'}</td>
                <td class="px-3.5 py-2.5 font-mono font-bold text-emerald-600 text-sm">${r.tiempo || '-'}</td>
                <td class="px-3.5 py-2.5 font-mono font-bold text-emerald-700">${r.ritmo || '-'}</td>
                <td class="px-3.5 py-2.5 font-mono text-rose-600 font-semibold">${r.fc_media || '-'}</td>
                <td class="px-3.5 py-2.5 font-mono text-rose-700 font-bold">${r.fc_max || '-'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
  container.innerHTML = html;
}

function renderCompetitionsSection(seasonKey) {
  const container = document.getElementById('competitions-table-container');
  if (!container) return;

  const compsData = (state.competitionsData && state.competitionsData.competitions) || {};
  const list = compsData[seasonKey] || [];

  if (!list.length) {
    container.innerHTML = `
      <div class="p-8 text-center bg-slate-50 border border-slate-200 rounded-xl text-slate-500 text-xs">
        <p class="font-semibold text-slate-700 mb-1">No hay competiciones registradas en esta temporada.</p>
        <p class="text-[11px] text-slate-400">Puedes consultar temporadas anteriores mediante el selector superior.</p>
      </div>
    `;
    return;
  }

  let html = `
    <div class="overflow-x-auto rounded-xl border border-slate-200 shadow-2xs">
      <table class="w-full text-left text-xs whitespace-nowrap">
        <thead class="bg-slate-50 text-slate-700 font-semibold border-b border-slate-200 text-[11px]">
          <tr>
            <th class="px-3 py-2.5 sticky left-0 bg-slate-50 z-10">Nombre Competición</th>
            <th class="px-3 py-2.5">Fecha</th>
            <th class="px-3 py-2.5">Distancia</th>
            <th class="px-3 py-2.5 font-bold text-slate-900">Tiempo Total</th>
            <th class="px-3 py-2.5 text-sky-700 bg-sky-50/50">T. Natación</th>
            <th class="px-3 py-2.5 text-sky-700 bg-sky-50/50">Ritmo Natación</th>
            <th class="px-3 py-2.5">T1</th>
            <th class="px-3 py-2.5 text-amber-700 bg-amber-50/50">T. Bici</th>
            <th class="px-3 py-2.5 text-amber-700 bg-amber-50/50">Potencia Media Bici</th>
            <th class="px-3 py-2.5 text-amber-700 bg-amber-50/50">FC Media Bici</th>
            <th class="px-3 py-2.5 text-amber-700 bg-amber-50/50">FC Máx Bici</th>
            <th class="px-3 py-2.5 text-emerald-700 bg-emerald-50/50">T. Carrera</th>
            <th class="px-3 py-2.5 text-emerald-700 bg-emerald-50/50">Ritmo Carrera</th>
            <th class="px-3 py-2.5 text-emerald-700 bg-emerald-50/50">FC Media Carrera</th>
            <th class="px-3 py-2.5 text-emerald-700 bg-emerald-50/50">FC Máx Carrera</th>
            <th class="px-3 py-2.5 bg-yellow-50/60 font-bold text-slate-900">Posición Clasificación</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-200 text-slate-800">
          ${list.map(c => {
            const isRunOnly = c.modalidad === 'Carrera a pie';
            return `
              <tr class="hover:bg-slate-50/80 transition-colors">
                <td class="px-3 py-2.5 font-semibold text-slate-900 sticky left-0 bg-white z-10 shadow-xs">
                  <div class="flex items-center gap-1.5">
                    <span class="w-2 h-2 rounded-full ${isRunOnly ? 'bg-emerald-500' : 'bg-[#0284c7]'}"></span>
                    <span>${c.nombre}</span>
                  </div>
                  <span class="text-[10px] text-slate-400 font-normal block pl-3.5">${c.modalidad}</span>
                </td>
                <td class="px-3 py-2.5 font-mono text-slate-600 text-[11px]">${c.fecha}</td>
                <td class="px-3 py-2.5 font-semibold text-slate-700">${c.distancia}</td>
                <td class="px-3 py-2.5 font-mono font-bold text-slate-900 text-sm">${c.tiempo_total}</td>
                
                <!-- Natación -->
                <td class="px-3 py-2.5 font-mono ${c.tiempo_natacion !== '-' ? 'text-sky-700 font-semibold' : 'text-slate-400'} bg-sky-50/30">${c.tiempo_natacion}</td>
                <td class="px-3 py-2.5 font-mono ${c.ritmo_natacion !== '-' ? 'text-sky-800' : 'text-slate-400'} bg-sky-50/30 text-[11px]">${c.ritmo_natacion}</td>
                
                <!-- Transición 1 -->
                <td class="px-3 py-2.5 font-mono text-slate-600">${c.tiempo_t1}</td>
                
                <!-- Ciclismo -->
                <td class="px-3 py-2.5 font-mono ${c.tiempo_bici !== '-' ? 'text-amber-700 font-semibold' : 'text-slate-400'} bg-amber-50/30">${c.tiempo_bici}</td>
                <td class="px-3 py-2.5 font-mono font-bold ${c.potencia_media_bici !== '-' ? 'text-amber-700' : 'text-slate-400'} bg-amber-50/30">${c.potencia_media_bici}</td>
                <td class="px-3 py-2.5 font-mono text-slate-600 bg-amber-50/30">${c.fcmedia_bici}</td>
                <td class="px-3 py-2.5 font-mono text-slate-600 bg-amber-50/30">${c.fcmax_bici}</td>
                
                <!-- Carrera -->
                <td class="px-3 py-2.5 font-mono ${c.tiempo_carrera !== '-' ? 'text-emerald-700 font-semibold' : 'text-slate-400'} bg-emerald-50/30">${c.tiempo_carrera}</td>
                <td class="px-3 py-2.5 font-mono font-bold ${c.ritmo_carrera !== '-' ? 'text-emerald-800' : 'text-slate-400'} bg-emerald-50/30">${c.ritmo_carrera}</td>
                <td class="px-3 py-2.5 font-mono text-slate-600 bg-emerald-50/30">${c.fcmedia_carrera}</td>
                <td class="px-3 py-2.5 font-mono text-slate-600 bg-emerald-50/30">${c.fcmax_carrera}</td>
                
                <!-- Clasificación -->
                <td class="px-3 py-2.5 bg-yellow-50/40">
                  ${c.posicion && c.posicion !== '-' ? `
                    <span class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-800">
                      <span class="text-amber-600 inline-flex items-center">${getTrophyIcon('xs')}</span>
                      <span>${c.posicion}</span>
                    </span>
                  ` : `<span class="font-mono text-slate-400">-</span>`}
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
  container.innerHTML = html;
}

async function submitChatMessage() {
  const input = document.getElementById('chat-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;

  input.value = '';
  appendChatMessage('user', text);

  // Loading bubble
  const loaderId = appendChatLoader();

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text, history: state.chatHistory })
    });
    const data = await res.json();
    removeChatLoader(loaderId);
    appendChatMessage('assistant', data.reply);
  } catch (err) {
    removeChatLoader(loaderId);
    appendChatMessage('assistant', 'Lo siento, ocurrió un error al consultar con el entrenador.');
  }
}

function appendChatMessage(role, content) {
  state.chatHistory.push({ role, content });
  const container = document.getElementById('chat-messages-container');
  if (!container) return;

  const isUser = role === 'user';
  const msgEl = document.createElement('div');
  msgEl.className = `flex gap-3 ${isUser ? 'justify-end' : 'justify-start'}`;

  const formattedContent = formatCoachReport(content);

  msgEl.innerHTML = `
    ${!isUser ? `
      <div class="w-8 h-8 rounded-full bg-purple-100 border border-purple-200 flex items-center justify-center text-purple-700 shrink-0 font-bold text-xs">
        Coach
      </div>
    ` : ''}
    <div class="max-w-[85%] rounded-2xl p-3.5 text-xs leading-relaxed ${
      isUser 
        ? 'bg-[#0284c7] text-white rounded-tr-none shadow-xs' 
        : 'bg-slate-100 border border-slate-200 text-slate-800 rounded-tl-none prose prose-sm'
    }">
      ${formattedContent}
    </div>
  `;

  container.appendChild(msgEl);
  container.scrollTop = container.scrollHeight;
}

function appendChatLoader() {
  const container = document.getElementById('chat-messages-container');
  const id = 'loader-' + Date.now();
  const el = document.createElement('div');
  el.id = id;
  el.className = 'flex gap-3 justify-start';
  el.innerHTML = `
    <div class="w-8 h-8 rounded-full bg-purple-100 border border-purple-200 flex items-center justify-center text-purple-700 shrink-0 font-bold text-xs">
      Coach
    </div>
    <div class="bg-slate-100 border border-slate-200 rounded-2xl rounded-tl-none p-3.5 flex items-center gap-1.5">
      <span class="w-2 h-2 rounded-full bg-purple-600 animate-bounce"></span>
      <span class="w-2 h-2 rounded-full bg-purple-600 animate-bounce" style="animation-delay: 0.15s"></span>
      <span class="w-2 h-2 rounded-full bg-purple-600 animate-bounce" style="animation-delay: 0.3s"></span>
    </div>
  `;
  container.appendChild(el);
  container.scrollTop = container.scrollHeight;
  return id;
}

function removeChatLoader(id) {
  const el = document.getElementById(id);
  if (el) el.remove();
}

// Settings Modal
async function openSettingsModal() {
  const modal = document.getElementById('settings-modal');
  if (!modal) return;
  modal.classList.remove('hidden');

  if (state.athleteStatus) {
    const s = state.athleteStatus;
    const garminEmail = document.getElementById('input-garmin-email');
    if (garminEmail && s.garmin) garminEmail.value = s.garmin.has_credentials ? '••••••••' : '';
    const intervalsKey = document.getElementById('input-intervals-key');
    if (intervalsKey && s.intervals) intervalsKey.value = s.intervals.has_api_key ? '••••••••' : '';
    const intervalsId = document.getElementById('input-intervals-id');
    if (intervalsId && s.intervals) intervalsId.value = s.intervals.athlete_id || '';

    // Populate Gemini status
    const geminiInput = document.getElementById('input-gemini-key');
    const geminiBadge = document.getElementById('gemini-status-badge');
    if (geminiInput && s.ai) {
      geminiInput.value = s.ai.has_key ? '••••••••' : '';
    }
    if (geminiBadge && s.ai) {
      if (s.ai.has_key) {
        geminiBadge.className = 'px-2.5 py-0.5 rounded-full text-[10px] font-mono bg-purple-500/10 text-purple-400 border border-purple-500/30 flex items-center gap-1';
        geminiBadge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-purple-400 animate-pulse"></span> <span>Gemini IA Activo</span>';
      } else {
        geminiBadge.className = 'px-2.5 py-0.5 rounded-full text-[10px] font-mono bg-slate-200 text-slate-700 border border-slate-300';
        geminiBadge.innerHTML = '<span>Modo Experto Local</span>';
      }
    }
    
    // Populate thresholds
    if (s.thresholds) {
      populateThresholdsUI(s.thresholds);
    }
  }

  // If Intervals.icu is connected, fetch live thresholds to ensure always up-to-date
  if (state.athleteStatus?.intervals?.connected) {
    syncThresholds(true); // silent background sync
  }
}

function populateThresholdsUI(t) {
  if (!t) return;

  const ftpInput = document.getElementById('input-ftp');
  if (ftpInput && t.ftp) ftpInput.value = t.ftp;

  const runInput = document.getElementById('input-run-thresh');
  if (runInput && t.run_threshold_pace) runInput.value = t.run_threshold_pace;

  const cssInput = document.getElementById('input-css');
  if (cssInput && t.css_pace) cssInput.value = t.css_pace;

  const lthrInput = document.getElementById('input-lthr');
  if (lthrInput && t.lthr) lthrInput.value = t.lthr;

  const maxHrInput = document.getElementById('input-max-hr');
  if (maxHrInput && t.max_hr) maxHrInput.value = t.max_hr;

  const restHrInput = document.getElementById('input-rest-hr');
  if (restHrInput && t.rest_hr) restHrInput.value = t.rest_hr;

  // Detail breakdown container
  const detailContainer = document.getElementById('thresholds-disciplines-detail');
  if (detailContainer) {
    let syncInfo = '';
    if (t.last_sync) {
      syncInfo = `<div class="text-[10px] text-emerald-700 font-mono flex items-center justify-between mb-2">
        <span>Última sincronización: ${t.last_sync}</span>
        ${t.weight ? `<span class="text-slate-500">Peso: <strong class="text-slate-800">${t.weight} kg</strong></span>` : ''}
      </div>`;
    }

    let pzHtml = '';
    const bike = t.disciplines?.cycling;
    if (bike?.power_zones?.length) {
      const zPills = bike.power_zones.map(z => 
        `<div class="flex items-center justify-between py-0.5 px-1 rounded bg-white border border-slate-200 font-mono text-[10px]">
          <span class="text-slate-600">${z.name}</span>
          <span class="text-[#0284c7] font-bold">${z.min_watts}-${z.max_watts > 800 ? '+' : z.max_watts}W</span>
        </div>`
      ).join('');
      pzHtml = `
        <div class="mt-2">
          <span class="text-[10px] font-bold text-slate-700 uppercase tracking-wider block mb-1">Zonas de Potencia Ciclismo (Intervals)</span>
          <div class="grid grid-cols-2 sm:grid-cols-3 gap-1">${zPills}</div>
        </div>
      `;
    }

    let hrHtml = '';
    const run = t.disciplines?.running;
    if (run?.hr_zones?.length) {
      const zList = run.hr_zones.map((val, idx) => `Z${idx+1}: <${val}bpm`).join(' • ');
      hrHtml = `
        <div class="mt-2 text-[10px] font-mono text-slate-600">
          <span class="text-slate-700 font-bold uppercase">Zonas FC Carrera:</span> ${zList}
        </div>
      `;
    }

    detailContainer.innerHTML = syncInfo + pzHtml + hrHtml;
  }
}

async function syncThresholds(silent = false) {
  const btn = document.getElementById('btn-sync-thresholds');
  const badge = document.getElementById('thresholds-sync-badge');
  if (!silent && btn) {
    btn.disabled = true;
    btn.innerHTML = `<svg class="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path></svg> <span>Sincronizando...</span>`;
  }

  try {
    const res = await fetch('/api/thresholds/sync', { method: 'POST' });
    const data = await res.json();
    if (data.status === 'success' && data.thresholds) {
      populateThresholdsUI(data.thresholds);
      if (state.athleteStatus) {
        state.athleteStatus.thresholds = data.thresholds;
      }
      if (badge) {
        badge.className = 'px-2.5 py-0.5 rounded-full text-[10px] font-mono bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 flex items-center gap-1';
        badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span> <span>Sincronizado</span>`;
      }
    }
  } catch (err) {
    console.warn('Error syncing thresholds:', err);
  } finally {
    if (!silent && btn) {
      btn.disabled = false;
      btn.innerHTML = `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg> <span>Sincronizar</span>`;
    }
  }
}

function closeSettingsModal() {
  const modal = document.getElementById('settings-modal');
  if (modal) modal.classList.add('hidden');
}

async function saveSettings() {
  const emailVal = document.getElementById('input-garmin-email')?.value.trim();
  const passVal = document.getElementById('input-garmin-password')?.value;
  const intIdVal = document.getElementById('input-intervals-id')?.value.trim();
  const intKeyVal = document.getElementById('input-intervals-key')?.value.trim();
  const geminiVal = document.getElementById('input-gemini-key')?.value.trim();

  // Thresholds
  const ftpVal = parseInt(document.getElementById('input-ftp')?.value, 10);
  const runThreshVal = document.getElementById('input-run-thresh')?.value.trim();
  const cssVal = document.getElementById('input-css')?.value.trim();
  const lthrVal = parseInt(document.getElementById('input-lthr')?.value, 10);
  const maxHrVal = parseInt(document.getElementById('input-max-hr')?.value, 10);
  const restHrVal = parseInt(document.getElementById('input-rest-hr')?.value, 10);

  const payload = {};
  if (emailVal && emailVal !== '••••••••') payload.garmin_email = emailVal;
  if (passVal && passVal !== '••••••••') payload.garmin_password = passVal;
  if (intIdVal) payload.intervals_athlete_id = intIdVal;
  if (intKeyVal && intKeyVal !== '••••••••') payload.intervals_api_key = intKeyVal;
  if (geminiVal && geminiVal !== '••••••••') payload.gemini_api_key = geminiVal;

  if (!isNaN(ftpVal)) payload.ftp = ftpVal;
  if (runThreshVal) payload.run_threshold_pace = runThreshVal;
  if (cssVal) payload.css_pace = cssVal;
  if (!isNaN(lthrVal)) payload.lthr = lthrVal;
  if (!isNaN(maxHrVal)) payload.max_hr = maxHrVal;
  if (!isNaN(restHrVal)) payload.rest_hr_baseline = restHrVal;

  try {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    alert('Ajustes guardados con éxito.');
    closeSettingsModal();
    await loadStatus();
    await loadWeek(state.weekOffset);
  } catch (err) {
    alert('Error al guardar ajustes.');
  }
}

async function testGarmin() {
  const statusEl = document.getElementById('garmin-test-result');
  const email = document.getElementById('input-garmin-email')?.value.trim();
  const password = document.getElementById('input-garmin-password')?.value;

  if (statusEl) statusEl.textContent = 'Verificando sesión...';
  try {
    const bodyPayload = (email && password) ? { email, password } : {};
    const res = await fetch('/api/garmin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload)
    });
    const data = await res.json();
    if (data.status === 'success') {
      if (statusEl) statusEl.innerHTML = `<span class="text-emerald-400 font-bold">✓ Conectado como ${data.athlete_name}</span>`;
      await loadStatus();
      await loadWeek(state.weekOffset);
    } else {
      if (statusEl) statusEl.innerHTML = `<span class="text-rose-400 font-semibold">✗ ${data.message}</span>`;
    }
  } catch (err) {
    if (statusEl) statusEl.innerHTML = `<span class="text-rose-400 font-semibold">✗ Error de conexión</span>`;
  }
}

async function testIntervals() {
  const statusEl = document.getElementById('intervals-test-result');
  const athleteId = document.getElementById('input-intervals-id')?.value.trim() || '0';
  const apiKey = document.getElementById('input-intervals-key')?.value.trim();

  if (!apiKey) {
    if (statusEl) statusEl.innerHTML = '<span class="text-amber-400 font-semibold">Introduce tu API Key de Intervals.icu</span>';
    return;
  }

  if (statusEl) statusEl.textContent = 'Verificando con Intervals.icu...';
  try {
    const res = await fetch('/api/intervals/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ athlete_id: athleteId, api_key: apiKey })
    });
    const data = await res.json();
    if (data.status === 'success') {
      if (statusEl) statusEl.innerHTML = `<span class="text-emerald-400 font-bold">✓ Conectado: ${data.athlete_name} (FTP: ${data.ftp}W, Umbral: ${data.run_threshold_pace}/km)</span>`;
      if (data.thresholds) populateThresholdsUI(data.thresholds);
      await loadStatus();
      await loadWeek(state.weekOffset);
    } else {
      if (statusEl) statusEl.innerHTML = `<span class="text-rose-400 font-semibold">✗ ${data.message}</span>`;
    }
  } catch (err) {
    if (statusEl) statusEl.innerHTML = `<span class="text-rose-400 font-semibold">✗ Error de conexión</span>`;
  }
}

async function syncAllData() {
  setSyncSpinning(true);
  loadStatus();
  await loadWeek(state.weekOffset, true);
  if (state.currentTab === 'form') {
    await loadPMC(state.pmcDays, true);
    await loadHealthLoadHistory(state.healthDays, true);
    await loadWeeklyVolume(true);
  } else if (state.currentTab === 'tests') {
    await loadTestsPage(true);
  }
  setSyncSpinning(false);
}

// Helpers & Sport Presentation (Minimalist Frameless Icons)
function getTrophyIcon(size = 'sm') {
  const dim = size === 'lg' ? 'w-6 h-6' : (size === 'md' ? 'w-5 h-5' : (size === 'xs' ? 'w-3.5 h-3.5' : 'w-4 h-4'));
  return `<svg class="${dim} inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/></svg>`;
}
window.getTrophyIcon = getTrophyIcon;

function getSportIcon(type, size = 'sm') {
  const t = (type || '').toLowerCase();
  const dim = size === 'lg' ? 'w-6 h-6' : (size === 'md' ? 'w-5 h-5' : 'w-4 h-4');

  if (t === 'swimming') {
    // Minimalist Swimmer (Nadador)
    return `<svg class="${dim} inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="16.5" cy="6.5" r="2"/><path d="M6 12.5 11 8.5l4 2.5-2 3.5"/><path d="M2 17c1.5 0 2.5-1.5 4-1.5s2.5 1.5 4 1.5 2.5-1.5 4-1.5 2.5 1.5 4 1.5 2.5-1.5 4-1.5"/><path d="M2 20.5c1.5 0 2.5-1.5 4-1.5s2.5 1.5 4 1.5 2.5-1.5 4-1.5 2.5 1.5 4 1.5 2.5-1.5 4-1.5"/></svg>`;
  }
  if (t === 'cycling') {
    // Minimalist Bicycle (Bicicleta)
    return `<svg class="${dim} inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="18.5" cy="17.5" r="3.5"/><path d="M5.5 17.5 9.5 10h5.5l-3 7.5H5.5Z"/><path d="M12 17.5 9.5 10 8 7.5H6"/><path d="M18.5 17.5 15 10l1-2.5h2.5"/></svg>`;
  }
  if (t === 'running') {
    // Minimalist Running Shoe (Zapatilla de correr)
    return `<svg class="${dim} inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17.5h18v1.5a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 19v-3.2c0-1.4.9-2.6 2.2-3L8 11.5l2.5-4.5 2.5 1 2 3.5c2.5.8 4.8 2 6 4v2Z"/><path d="m10.5 10.5 1.8 1.2"/><path d="m12.5 12.2 1.8 1.2"/><path d="M2.5 17.5h19"/></svg>`;
  }
  if (t === 'strength') {
    // Minimalist Dumbbell (Mancuerna)
    return `<svg class="${dim} inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m6.5 6.5 11 11"/><path d="m3 10 7-7"/><path d="m14 21 7-7"/><path d="m2 6 4-4"/><path d="m18 22 4-4"/></svg>`;
  }
  if (t === 'other' || t === 'note') {
    return `<svg class="${dim} inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8M10 9H8"/></svg>`;
  }
  return `<svg class="${dim} inline-block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>`;
}

function getSportBadge(type, size = 'sm') {
  const t = (type || '').toLowerCase();
  const icon = getSportIcon(t, size);
  let colorClass = 'text-slate-600';
  if (t === 'swimming') colorClass = 'text-[#00a8cc]';
  else if (t === 'cycling') colorClass = 'text-[#d97706]';
  else if (t === 'running') colorClass = 'text-[#059669]';
  else if (t === 'strength') colorClass = 'text-[#7c3aed]';

  return `<span class="inline-flex items-center justify-center ${colorClass} shrink-0">${icon}</span>`;
}

function getSportBorderLeftClass(type) {
  const t = (type || '').toLowerCase();
  if (t === 'swimming') return 'border-l-[3.5px] border-l-[#00a8cc]';
  if (t === 'cycling') return 'border-l-[3.5px] border-l-[#d97706]';
  if (t === 'running') return 'border-l-[3.5px] border-l-[#059669]';
  if (t === 'strength') return 'border-l-[3.5px] border-l-[#7c3aed]';
  return 'border-l-[3.5px] border-l-slate-300';
}

function formatCoachReport(text) {
  if (!text) return '';

  const escapeHtml = (str) => str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const inlineFormat = (str) => escapeHtml(str)
    .replace(/`([^`]+)`/g, '<code class="px-1 py-0.5 rounded bg-slate-100 text-slate-800 font-mono text-[11px]">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong class="font-semibold text-slate-900">$1</strong>')
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');

  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const htmlParts = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Markdown Table block: header line with '|', followed by separator '| --- |'
    if (trimmed.includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1].trim())) {
      const parseCells = (ln) => ln.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const headers = parseCells(trimmed);
      i += 2; // skip header + separator
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|') && !/^#{1,4}\s/.test(lines[i].trim())) {
        rows.push(parseCells(lines[i]));
        i++;
      }
      const thead = headers.map(h => `<th class="py-1.5 px-2.5 text-left font-bold text-slate-700 bg-slate-100/90 border-b border-slate-200 whitespace-nowrap">${inlineFormat(h)}</th>`).join('');
      const tbody = rows.map(r => {
        const tds = r.map((c, cIdx) => `<td class="py-1.5 px-2.5 border-b border-slate-100 ${cIdx === 0 ? 'font-semibold text-slate-900 whitespace-nowrap' : 'text-slate-700 font-mono text-[11px]'}">${inlineFormat(c)}</td>`).join('');
        return `<tr class="hover:bg-slate-50/80">${tds}</tr>`;
      }).join('');
      htmlParts.push(
        `<div class="overflow-x-auto my-2.5 rounded-lg border border-slate-200 bg-white shadow-2xs">` +
        `<table class="w-full text-[11px] border-collapse"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`
      );
      continue;
    }

    // Headings
    const hMatch = trimmed.match(/^(#{2,4})\s+(.*)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      const cls = lvl === 2
        ? 'font-bold text-slate-900 text-sm mt-3.5 mb-1.5 pb-1 border-b border-purple-200/70'
        : (lvl === 3 ? 'font-bold text-slate-900 text-xs mt-3 mb-1' : 'font-semibold text-slate-800 text-xs mt-2 mb-1');
      htmlParts.push(`<h4 class="${cls}">${inlineFormat(hMatch[2])}</h4>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^[-*_]{3,}$/.test(trimmed)) {
      htmlParts.push('<hr class="my-2 border-slate-200" />');
      i++;
      continue;
    }

    // Unordered list block
    if (/^[-*•]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(`<li class="pl-0.5">${inlineFormat(lines[i].trim().replace(/^[-*•]\s+/, ''))}</li>`);
        i++;
      }
      htmlParts.push(`<ul class="list-disc pl-4 space-y-1 my-1.5">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list block
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li class="pl-0.5">${inlineFormat(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      htmlParts.push(`<ol class="list-decimal pl-4 space-y-1 my-1.5">${items.join('')}</ol>`);
      continue;
    }

    // Regular paragraph (merge consecutive non-special lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^#{2,4}\s/.test(lines[i].trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !(lines[i].trim().includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1].trim()))
    ) {
      paraLines.push(inlineFormat(lines[i].trim()));
      i++;
    }
    if (paraLines.length > 0) {
      htmlParts.push(`<p class="my-1.5">${paraLines.join('<br/>')}</p>`);
    }
  }

  return htmlParts.join('');
}

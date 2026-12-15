(function(){
  "use strict";

  const BASE = typeof window.TI_BASE === "string" ? window.TI_BASE : "./";
  const isChapterShell = BASE !== "./" && BASE !== "";
  const CONFIG_URL = BASE + "config.json";
  const DATA_URL = BASE + "data/lectures.json";

  /* =========================================================================
     SUPABASE / VOTING CONFIG
     -------------------------------------------------------------------------
     CONFIG.mode:
       "local"    -> picks live in this browser only (demo / offline testing)
       "supabase" -> picks are shared with everyone in the same chapter

     Root browse-only pages never import Supabase or call any voting endpoints.
     ========================================================================= */
  const CONFIG = {
    mode: "supabase",
    supabaseUrl: "https://glcrggyueighrzjftzmn.supabase.co/",
    supabaseKey: "sb_publishable_jEzswfOvBmiH60n-hDcrqg_f7OtSz9q",
    tallyView: "lecture_tallies",
    speakerView: "speaker_tallies",
    signInFn: "sign_in",
    setVoteFn: "set_vote",
    myVotesFn: "my_votes",
    nameSuggestFn: "name_suggestions",
    adminListVotersFn: "admin_list_voters",
    adminRemoveVoterFn: "admin_remove_voter",
    adminClearChapterFn: "admin_clear_chapter"
  };

  const LS_DARK = "ti-dark-mode";
  const LS_LAST_CHAPTER = "ti-last-chapter-v1";

  // Row shape: [lecture, speaker, theme, available, notes, id]
  const ROWS = [];
  const THEMES = [];
  const counts = Object.create(null);       // lecture_id -> number of picks
  const speakerVotes = Object.create(null); // speaker_slug -> distinct voters in this chapter
  const mine = new Set();                   // lecture_ids picked by the signed-in voter
  const pending = new Set();                // lecture_ids with a write in flight

  let rowRefs = Object.create(null);
  let chapters = [];
  let activeChapter = null;                 // { slug, name } in chapter mode, null in browse-only mode
  let invalidChapterNotice = "";
  let dataError = "";
  let userId = null;
  let userName = "";
  let booted = false;
  let store = null;
  let db = null;
  let sortKey = 1;
  let sortDir = 1;
  let lastView = [];

  // Chapter admin state (passcode lives only in memory + tab-scoped sessionStorage)
  let adminPasscode = "";
  let adminVoters = [];
  let adminConfirmVoterId = null;
  let adminBusy = false;

  // DOM references populated once the shell is mounted
  let tb, q, availSel, themeBox, themeSummary, themeList, themeCount;
  let countEl, mineEl, onlyMineEl, statusEl, refreshBtn, toastEl;
  let nameInput, signInBtn, signOutBtn;
  let adminOpenBtn, adminDialog, adminCloseBtn;
  let adminSignInView, adminLoginForm, adminPassInput, adminLoginBtn, adminLoginErr;
  let adminPanelView, adminRefreshBtn, adminSignOutBtn, adminPanelMsg;
  let adminVoterSummary, adminVoterFilter, adminVoterList;
  let adminClearConfirm, adminClearBtn;

  function esc(s){
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function escAttr(s){
    return esc(s).replace(/'/g, "&#39;").replace(/"/g, "&quot;");
  }

  function lsGet(k, d){
    try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch(e){ return d; }
  }

  function lsSet(k, v){
    try { localStorage.setItem(k, JSON.stringify(v)); } catch(e){}
  }

  function lsGetRaw(k){
    try { return localStorage.getItem(k); } catch(e){ return null; }
  }

  function lsSetRaw(k, v){
    try { localStorage.setItem(k, v); } catch(e){}
  }

  function ssGetRaw(k){
    try { return sessionStorage.getItem(k); } catch(e){ return null; }
  }

  function ssSetRaw(k, v){
    try { sessionStorage.setItem(k, v); } catch(e){}
  }

  function ssRemove(k){
    try { sessionStorage.removeItem(k); } catch(e){}
  }

  function normalizeName(s){
    return String(s || "").replace(/\s+/g, " ").trim();
  }

  function speakerSlugOfLecture(id){
    return String(id).replace(/-\d+$/, "");
  }

  function detectChapterSlug(){
    if (typeof window.TI_CHAPTER === "string" && window.TI_CHAPTER.trim()){
      return window.TI_CHAPTER.trim().toLowerCase();
    }
    if (!isChapterShell) return null;
    const parts = window.location.pathname.split("/").filter(Boolean);
    if (parts.length && /^index\.html?$/i.test(parts[parts.length - 1])){
      parts.pop();
    }
    if (!parts.length) return null;
    try {
      return decodeURIComponent(parts[parts.length - 1]).toLowerCase();
    } catch (e){
      return parts[parts.length - 1].toLowerCase();
    }
  }

  function chapterKey(prefix){
    return prefix + ":" + (activeChapter ? activeChapter.slug : "none");
  }

  function toast(msg, durationMs){
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(function(){
      toastEl.classList.remove("show");
    }, durationMs || 3200);
  }

  /* --- dark mode --- */
  function initDarkMode(){
    const btn = document.getElementById("darkToggle");
    if (!btn) return;
    let on = lsGetRaw(LS_DARK) === "1";
    function apply(state){
      document.body.classList.toggle("dark", state);
      btn.setAttribute("aria-pressed", state ? "true" : "false");
      btn.textContent = state ? "Light mode" : "Dark mode";
    }
    apply(on);
    btn.addEventListener("click", function(){
      on = !document.body.classList.contains("dark");
      apply(on);
      lsSetRaw(LS_DARK, on ? "1" : "0");
    });
  }

  /* --- chapter registry --- */
  async function loadConfig(){
    const res = await fetch(CONFIG_URL);
    if (!res.ok) throw new Error("HTTP " + res.status + (res.statusText ? " " + res.statusText : ""));
    const cfg = await res.json();
    if (!cfg || !Array.isArray(cfg.chapters)){
      throw new Error("config.json must contain a chapters array");
    }
    chapters = cfg.chapters
      .filter(function(ch){ return ch && typeof ch.slug === "string" && ch.slug.trim() && typeof ch.name === "string" && ch.name.trim(); })
      .map(function(ch){
        return { slug: ch.slug.trim().toLowerCase(), name: ch.name.trim() };
      });
  }

  /* --- mount shared markup --- */
  function mountShell(){
    const app = document.getElementById("app");
    const isChapter = !!activeChapter;
    const lastSlug = lsGetRaw(LS_LAST_CHAPTER);

    let topNavHtml = "";
    if (isChapter){
      topNavHtml =
        "<div class='chapter-nav'>" +
          "<a href='" + escAttr(BASE) + "'>&larr; General lecture index (browse only)</a>" +
          "<button type='button' id='adminOpenBtn' class='admin-trigger'>Chapter admin</button>" +
        "</div>";
    } else if (chapters.length){
      const links = chapters.map(function(ch){
        const isLast = lastSlug === ch.slug;
        return "<a href='" + escAttr(BASE + ch.slug + "/") + "'" +
          (isLast ? " class='last-used' title='Last chapter you signed in to'" : "") + ">" +
          esc(ch.name) + (isLast ? "<span class='last-tag'>(last signed in)</span>" : "") +
          "</a>";
      }).join("");
      topNavHtml =
        "<nav class='chapters' aria-label='Supported chapters'>" +
          "<span class='chapters-label'>Chapters:</span>" + links +
          "<span class='chapters-hint'>Select your chapter to vote.</span>" +
        "</nav>";
    }

    const heading = isChapter
      ? "Thomistic Institute U.S. Speaker Menu: " + esc(activeChapter.name)
      : "Thomistic Institute U.S. Speaker Menu: Full Lecture Index";

    const subtitle = isChapter
      ? "Source: U.S. Speaker Menu. Availability reflects the menu's markers for spring 2027 and defaults to yes. Votes here are for " + esc(activeChapter.name) + " only."
      : "Source: U.S. Speaker Menu. Availability reflects the menu's markers for spring 2027 and defaults to yes.";

    const whoHtml = isChapter
      ? "<div class='who' id='who'>" +
          "<span id='whoSignedOut' style='display:contents'>" +
            "<span class='who-chapter'>Signing in to <b>" + esc(activeChapter.name) + "</b></span>" +
            "<label for='nameInput'>Your name</label>" +
            "<input type='text' id='nameInput' placeholder='e.g. Maria Alvarez' autocomplete='off' maxlength='60' list='nameOptions'>" +
            "<datalist id='nameOptions'></datalist>" +
            "<button type='button' id='signInBtn'>Continue</button>" +
          "</span>" +
          "<span id='whoSignedIn' hidden style='display:contents'>" +
            "<span>Signed in to " + esc(activeChapter.name) + " as <b id='whoName'></b></span>" +
            "<button type='button' id='signOutBtn'>Not you?</button>" +
          "</span>" +
        "</div>"
      : "";

    const voteControlsHtml = isChapter
      ? "<label class='chk' title='Show only the lectures you have marked'>" +
          "<input type='checkbox' id='onlyMine'> Only my picks" +
        "</label>"
      : "";

    const refreshHtml = isChapter
      ? "<button type='button' id='refresh' hidden>Refresh counts</button>" +
        "<span class='count' id='mine'></span>"
      : "";

    const voteHeadersHtml = isChapter
      ? "<th class='pickcol' title='Tick the lectures you would like to see'>&#10003;</th>" +
        "<th data-k='5' class='votecol'>Votes <span class='arrow'></span></th>"
      : "";

    const adminDialogHtml = isChapter
      ? "<dialog id='adminDialog' class='admin-dialog' aria-labelledby='adminDialogTitle'>" +
          "<div class='admin-header'>" +
            "<h2 id='adminDialogTitle'>Chapter admin: " + esc(activeChapter.name) + "</h2>" +
            "<button type='button' id='adminCloseBtn' class='admin-close' aria-label='Close chapter admin'>Close</button>" +
          "</div>" +
          "<div id='adminSignInView' class='admin-body'>" +
            "<p class='admin-desc'>Enter the chapter admin passcode for <b>" + esc(activeChapter.name) + "</b> to manage voters and votes.</p>" +
            "<form id='adminLoginForm' class='admin-login-form'>" +
              "<label class='sr-only' for='adminPassInput'>Chapter admin passcode</label>" +
              "<input type='password' id='adminPassInput' placeholder='Chapter admin passcode' autocomplete='current-password' required>" +
              "<button type='submit' id='adminLoginBtn'>Sign in</button>" +
            "</form>" +
            "<div id='adminLoginErr' class='admin-msg err' role='alert'></div>" +
          "</div>" +
          "<div id='adminPanelView' class='admin-body' hidden>" +
            "<div class='admin-toolbar'>" +
              "<span class='admin-signed-note'>Signed in for <b>" + esc(activeChapter.name) + "</b></span>" +
              "<div class='admin-toolbar-actions'>" +
                "<button type='button' id='adminRefreshBtn'>Refresh</button>" +
                "<button type='button' id='adminSignOutBtn'>Sign out</button>" +
              "</div>" +
            "</div>" +
            "<div id='adminPanelMsg' class='admin-msg' role='status' aria-live='polite'></div>" +
            "<div class='admin-section'>" +
              "<div class='admin-section-head'>" +
                "<h3>Voters in " + esc(activeChapter.name) + "</h3>" +
                "<span id='adminVoterSummary' class='admin-summary'></span>" +
              "</div>" +
              "<p class='admin-hint'>Removing a voter deletes both their voter record and all of their votes in this chapter.</p>" +
              "<input type='text' id='adminVoterFilter' class='admin-filter' placeholder='Filter voters by name...' autocomplete='off'>" +
              "<div id='adminVoterList' class='admin-voter-list'></div>" +
            "</div>" +
            "<div class='admin-section admin-danger'>" +
              "<h3>Reset all votes in " + esc(activeChapter.name) + "</h3>" +
              "<p class='admin-hint'>Permanently removes every voter record and vote in <b>" + esc(activeChapter.name) + "</b>. This cannot be undone.</p>" +
              "<div class='admin-clear-row'>" +
                "<label for='adminClearConfirm'>Type <code>" + esc(activeChapter.slug) + "</code> to confirm:</label>" +
                "<input type='text' id='adminClearConfirm' placeholder='" + escAttr(activeChapter.slug) + "' autocomplete='off' spellcheck='false'>" +
                "<button type='button' id='adminClearBtn' class='btn-danger' disabled>Remove all votes</button>" +
              "</div>" +
            "</div>" +
          "</div>" +
        "</dialog>"
      : "";

    app.innerHTML =
      "<button type='button' id='darkToggle' aria-pressed='false' title='Toggle dark mode'>Dark mode</button>" +
      (isChapter ? topNavHtml : "") +
      "<h1>" + heading + "</h1>" +
      "<div class='sub'>" + subtitle + "</div>" +
      (isChapter ? "" : topNavHtml) +
      whoHtml +
      "<div class='bar'>" +
        "<details id='themeBox'>" +
          "<summary id='themeSummary'>Themes: all</summary>" +
          "<div class='panel'>" +
            "<div class='panelbar'>" +
              "<button type='button' id='allThemes'>All</button>" +
              "<button type='button' id='noThemes'>None</button>" +
              "<span id='themeCount'></span>" +
            "</div>" +
            "<div id='themeList'></div>" +
          "</div>" +
        "</details>" +
        "<select id='avail' aria-label='Filter by availability'>" +
          "<option value=''>Available: all</option>" +
          "<option value='Yes' selected>Available: Yes</option>" +
          "<option value='No'>Available: No</option>" +
        "</select>" +
        "<input type='text' id='q' placeholder='Search lecture, speaker, theme, notes...'>" +
        voteControlsHtml +
        "<button type='button' id='csv'>Download CSV (current view)</button>" +
        refreshHtml +
        "<span class='count' id='count'></span>" +
      "</div>" +
      "<div class='status' id='status'>" + (isChapter ? "Loading preferences&hellip;" : "") + "</div>" +
      "<div class='wrap'>" +
        "<table>" +
          "<thead><tr>" +
            voteHeadersHtml +
            "<th data-k='0'>Lecture <span class='arrow'></span></th>" +
            "<th data-k='1'>Speaker <span class='arrow'></span></th>" +
            "<th data-k='2'>Theme <span class='arrow'></span></th>" +
            "<th data-k='3'>Available <span class='arrow'></span></th>" +
            "<th data-k='4'>Availability Notes <span class='arrow'></span></th>" +
          "</tr></thead>" +
          "<tbody id='tb'></tbody>" +
        "</table>" +
      "</div>" +
      adminDialogHtml +
      "<div id='toast' role='status' aria-live='polite'></div>";

    tb = document.getElementById("tb");
    q = document.getElementById("q");
    availSel = document.getElementById("avail");
    themeBox = document.getElementById("themeBox");
    themeSummary = document.getElementById("themeSummary");
    themeList = document.getElementById("themeList");
    themeCount = document.getElementById("themeCount");
    countEl = document.getElementById("count");
    mineEl = document.getElementById("mine");
    onlyMineEl = document.getElementById("onlyMine");
    statusEl = document.getElementById("status");
    refreshBtn = document.getElementById("refresh");
    toastEl = document.getElementById("toast");
    nameInput = document.getElementById("nameInput");
    signInBtn = document.getElementById("signInBtn");
    signOutBtn = document.getElementById("signOutBtn");

    adminOpenBtn = document.getElementById("adminOpenBtn");
    adminDialog = document.getElementById("adminDialog");
    adminCloseBtn = document.getElementById("adminCloseBtn");
    adminSignInView = document.getElementById("adminSignInView");
    adminLoginForm = document.getElementById("adminLoginForm");
    adminPassInput = document.getElementById("adminPassInput");
    adminLoginBtn = document.getElementById("adminLoginBtn");
    adminLoginErr = document.getElementById("adminLoginErr");
    adminPanelView = document.getElementById("adminPanelView");
    adminRefreshBtn = document.getElementById("adminRefreshBtn");
    adminSignOutBtn = document.getElementById("adminSignOutBtn");
    adminPanelMsg = document.getElementById("adminPanelMsg");
    adminVoterSummary = document.getElementById("adminVoterSummary");
    adminVoterFilter = document.getElementById("adminVoterFilter");
    adminVoterList = document.getElementById("adminVoterList");
    adminClearConfirm = document.getElementById("adminClearConfirm");
    adminClearBtn = document.getElementById("adminClearBtn");

    initDarkMode();
    bindCommonEvents();
    if (isChapter){
      bindVotingEvents();
      bindAdminEvents();
    }
  }

  function showDataError(message){
    dataError = message;
    ROWS.length = 0;
    if (tb) tb.innerHTML = "";
    if (themeList) themeList.innerHTML = "";
    THEMES.length = 0;
    if (statusEl){
      statusEl.className = "status err";
      statusEl.textContent = message;
    }
  }

  async function loadLectures(){
    let data;
    try {
      const res = await fetch(DATA_URL);
      if (!res.ok) throw new Error("HTTP " + res.status + (res.statusText ? " " + res.statusText : ""));
      data = await res.json();
    } catch (err){
      const detail = err && err.message ? err.message : "unknown error";
      const hint = location.protocol === "file:"
        ? " Browsers block fetch() on file:// pages, so this file cannot load its lecture data when opened by double-click. Serve the folder over HTTP instead (for example: python3 -m http.server)."
        : " Check that " + DATA_URL + " exists and contains valid JSON.";
      showDataError("Could not load lecture data from " + DATA_URL + " (" + detail + ")." + hint);
      return false;
    }

    if (!Array.isArray(data)){
      showDataError("Lecture data in " + DATA_URL + " is invalid: expected a JSON array.");
      return false;
    }
    if (data.length === 0){
      showDataError("Lecture data in " + DATA_URL + " is empty: expected at least one lecture.");
      return false;
    }

    const seen = new Set();
    for (let i = 0; i < data.length; i++){
      const row = data[i];
      if (!row || typeof row !== "object" || Array.isArray(row)){
        showDataError("Lecture data in " + DATA_URL + " is invalid: entry " + (i + 1) + " is not an object.");
        return false;
      }
      if (typeof row.id !== "string" || !row.id.trim()){
        showDataError("Lecture data in " + DATA_URL + " is invalid: entry " + (i + 1) + " is missing an id.");
        return false;
      }
      if (seen.has(row.id)){
        showDataError("Lecture data in " + DATA_URL + " is invalid: duplicate id " + JSON.stringify(row.id) + ".");
        return false;
      }
      seen.add(row.id);
    }

    ROWS.length = 0;
    data.forEach(function(row){
      ROWS.push([
        row.lecture,
        row.speaker,
        row.theme,
        row.available ? "Yes" : "No",
        row.notes == null ? "" : String(row.notes),
        row.id
      ]);
    });
    dataError = "";
    return true;
  }

  function buildThemes(){
    THEMES.length = 0;
    Array.from(new Set(ROWS.map(function(r){ return r[2]; }))).sort()
      .forEach(function(t){ THEMES.push(t); });

    themeList.innerHTML = "";
    THEMES.forEach(function(t){
      const label = document.createElement("label");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = t;
      label.appendChild(cb);
      const span = document.createElement("span");
      span.textContent = t;
      label.appendChild(span);
      cb.addEventListener("change", render);
      themeList.appendChild(label);
    });
  }

  function selectedThemes(){
    return Array.prototype.slice.call(themeList.querySelectorAll("input:checked"))
      .map(function(cb){ return cb.value; });
  }

  /* --- demo store: chapter-scoped, this browser only --- */
  function rebuildLocalTallies(){
    Object.keys(counts).forEach(function(k){ delete counts[k]; });
    Object.keys(speakerVotes).forEach(function(k){ delete speakerVotes[k]; });
    const allVotes = lsGet(chapterKey("ti-local-votes-v2"), {});
    const speakerVoters = Object.create(null);
    Object.keys(allVotes).forEach(function(voterKey){
      const ids = Array.isArray(allVotes[voterKey]) ? allVotes[voterKey] : [];
      ids.forEach(function(id){
        counts[id] = (counts[id] || 0) + 1;
        const slug = speakerSlugOfLecture(id);
        if (!speakerVoters[slug]) speakerVoters[slug] = new Set();
        speakerVoters[slug].add(voterKey);
      });
    });
    Object.keys(speakerVoters).forEach(function(slug){
      speakerVotes[slug] = speakerVoters[slug].size;
    });
  }

  const localStore = {
    async init(){
      rebuildLocalTallies();
      const saved = lsGet(chapterKey("ti-speaker-voter-v2"), null);
      if (saved && saved.name){
        try { await this.signIn(saved.name); } catch (e){ lsSet(chapterKey("ti-speaker-voter-v2"), null); }
      }
    },
    async refresh(){
      rebuildLocalTallies();
      mine.clear();
      if (userId){
        const allVotes = lsGet(chapterKey("ti-local-votes-v2"), {});
        (allVotes[userId] || []).forEach(function(id){ mine.add(id); });
      }
    },
    async refreshTallies(){ rebuildLocalTallies(); },
    async refreshSpeakerTallies(){ rebuildLocalTallies(); },
    async signIn(name){
      const clean = normalizeName(name);
      if (clean.length < 2) throw new Error("Please enter at least two characters.");
      const norm = clean.toLowerCase();
      const roster = lsGet(chapterKey("ti-local-roster-v2"), {});
      if (!roster[norm]){
        roster[norm] = clean;
        lsSet(chapterKey("ti-local-roster-v2"), roster);
      }
      userName = roster[norm];
      userId = "local-" + norm;
      lsSet(chapterKey("ti-speaker-voter-v2"), { id: userId, name: userName });
      lsSetRaw(LS_LAST_CHAPTER, activeChapter.slug);
      await this.refresh();
      return userName;
    },
    async signOut(){
      userId = null;
      userName = "";
      mine.clear();
      lsSet(chapterKey("ti-speaker-voter-v2"), null);
    },
    async nameSuggestions(){
      const roster = lsGet(chapterKey("ti-local-roster-v2"), {});
      return Object.values(roster).sort(function(a, b){ return a.toLowerCase().localeCompare(b.toLowerCase()); });
    },
    async setVote(id, want){
      await new Promise(function(r){ setTimeout(r, 120); });
      const allVotes = lsGet(chapterKey("ti-local-votes-v2"), {});
      const set = new Set(Array.isArray(allVotes[userId]) ? allVotes[userId] : []);
      if (want) set.add(id); else set.delete(id);
      allVotes[userId] = Array.from(set);
      lsSet(chapterKey("ti-local-votes-v2"), allVotes);
      rebuildLocalTallies();
    },
    async adminListVoters(){
      throw new Error("Chapter admin is only available when shared storage (Supabase) is connected.");
    },
    async adminRemoveVoter(){
      throw new Error("Chapter admin is only available when shared storage (Supabase) is connected.");
    },
    async adminClearChapter(){
      throw new Error("Chapter admin is only available when shared storage (Supabase) is connected.");
    }
  };

  /* --- shared store: chapter-scoped Supabase --- */
  const supaStore = {
    async init(){
      const mod = await import("https://esm.sh/@supabase/supabase-js@2");
      db = mod.createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey);

      await this.refreshTallies();

      const saved = lsGet(chapterKey("ti-speaker-voter-v2"), null);
      if (saved && saved.name){
        try {
          await this.signIn(saved.name);
        } catch (e){
          lsSet(chapterKey("ti-speaker-voter-v2"), null);
        }
      }
    },

    async refreshTallies(){
      Object.keys(counts).forEach(function(k){ delete counts[k]; });

      let from = 0;
      for (;;){
        const res = await db.from(CONFIG.tallyView)
          .select("id,votes")
          .eq("chapter_slug", activeChapter.slug)
          .range(from, from + 999);
        if (res.error) throw res.error;
        (res.data || []).forEach(function(row){ counts[row.id] = row.votes; });
        if (!res.data || res.data.length < 1000) break;
        from += 1000;
      }

      await this.refreshSpeakerTallies();
    },

    async refresh(){
      await this.refreshTallies();
      if (!userId) return;
      mine.clear();
      const mv = await db.rpc(CONFIG.myVotesFn, {
        p_chapter: activeChapter.slug,
        p_voter: userId
      });
      if (mv.error) throw mv.error;
      (mv.data || []).forEach(function(r){
        mine.add(typeof r === "string" ? r : r.lecture_id);
      });
    },

    async refreshSpeakerTallies(){
      Object.keys(speakerVotes).forEach(function(k){ delete speakerVotes[k]; });
      let from = 0;
      for (;;){
        const res = await db.from(CONFIG.speakerView)
          .select("id,voters")
          .eq("chapter_slug", activeChapter.slug)
          .range(from, from + 999);
        if (res.error) throw res.error;
        (res.data || []).forEach(function(row){ speakerVotes[row.id] = row.voters; });
        if (!res.data || res.data.length < 1000) break;
        from += 1000;
      }
    },

    async signIn(name){
      const clean = normalizeName(name);
      if (clean.length < 2) throw new Error("Please enter at least two characters.");
      const res = await db.rpc(CONFIG.signInFn, {
        p_chapter: activeChapter.slug,
        p_name: clean
      });
      if (res.error) throw res.error;
      const row = Array.isArray(res.data) ? res.data[0] : res.data;
      if (!row || !row.id) throw new Error("Could not sign in.");

      userId = row.id;
      userName = row.name;
      lsSet(chapterKey("ti-speaker-voter-v2"), { id: userId, name: userName });
      lsSetRaw(LS_LAST_CHAPTER, activeChapter.slug);
      await this.refresh();
      return userName;
    },

    async signOut(){
      userId = null;
      userName = "";
      mine.clear();
      lsSet(chapterKey("ti-speaker-voter-v2"), null);
    },

    async nameSuggestions(){
      const res = await db.rpc(CONFIG.nameSuggestFn, {
        p_chapter: activeChapter.slug
      });
      if (res.error) return [];
      return (res.data || []).map(function(r){ return typeof r === "string" ? r : r.name; });
    },

    async setVote(id, want){
      if (!userId) throw new Error("Sign in first.");
      const res = await db.rpc(CONFIG.setVoteFn, {
        p_chapter: activeChapter.slug,
        p_voter: userId,
        p_lecture: id,
        p_on: !!want
      });
      if (res.error) throw res.error;
    },

    async adminListVoters(passcode){
      const res = await db.rpc(CONFIG.adminListVotersFn, {
        p_chapter: activeChapter.slug,
        p_passcode: passcode
      });
      if (res.error) throw res.error;
      if (!res.data || !res.data.ok){
        const err = new Error((res.data && res.data.error) || "Invalid passcode.");
        err.isAuthError = true;
        throw err;
      }
      return Array.isArray(res.data.voters) ? res.data.voters : [];
    },

    async adminRemoveVoter(passcode, voterId){
      const res = await db.rpc(CONFIG.adminRemoveVoterFn, {
        p_chapter: activeChapter.slug,
        p_passcode: passcode,
        p_voter: voterId
      });
      if (res.error) throw res.error;
      if (!res.data || !res.data.ok){
        const msg = (res.data && res.data.error) || "Could not remove voter.";
        const err = new Error(msg);
        if (/invalid passcode|too many failed attempts/i.test(msg)) err.isAuthError = true;
        throw err;
      }
      return res.data;
    },

    async adminClearChapter(passcode){
      const res = await db.rpc(CONFIG.adminClearChapterFn, {
        p_chapter: activeChapter.slug,
        p_passcode: passcode
      });
      if (res.error) throw res.error;
      if (!res.data || !res.data.ok){
        const msg = (res.data && res.data.error) || "Could not clear chapter votes.";
        const err = new Error(msg);
        if (/invalid passcode|too many failed attempts/i.test(msg)) err.isAuthError = true;
        throw err;
      }
      return res.data;
    }
  };

  function paintRow(id){
    const ref = rowRefs[id];
    if (!ref) return;
    const on = mine.has(id);
    ref.cb.checked = on;
    ref.cb.disabled = pending.has(id) || !userId;
    ref.tr.classList.toggle("mine", on);
    const n = counts[id] || 0;
    ref.count.textContent = n;
    ref.count.className = "n" + (n ? "" : " zero");
  }

  function paintSpeakerTallies(){
    if (!activeChapter) return;
    Array.prototype.forEach.call(tb.querySelectorAll("tr[data-id]"), function(tr){
      const el = tr.querySelector(".spk-votes");
      if (!el) return;
      const slug = speakerSlugOfLecture(tr.getAttribute("data-id"));
      const n = speakerVotes[slug] || 0;
      el.textContent = n;
      el.className = "spk-votes" + (n ? "" : " zero");
      el.title = n
        ? n + " voter" + (n === 1 ? "" : "s") + " in " + activeChapter.name + " picked at least one of this speaker's lectures"
        : "No one in " + activeChapter.name + " has picked this speaker's lectures yet";
    });
  }

  function updateStatus(){
    if (dataError){
      statusEl.className = "status err";
      statusEl.textContent = dataError;
      return;
    }
    if (!activeChapter){
      statusEl.className = "status";
      statusEl.textContent = "";
      return;
    }

    const n = mine.size;
    mineEl.textContent = n ? n + " picked" : "";
    if (!booted) return;
    statusEl.className = "status";

    const whoSignedOut = document.getElementById("whoSignedOut");
    const whoSignedIn = document.getElementById("whoSignedIn");
    const signedIn = !!userId;
    whoSignedOut.hidden = signedIn;
    whoSignedIn.hidden = !signedIn;
    if (signedIn) document.getElementById("whoName").textContent = userName;

    if (!signedIn){
      statusEl.innerHTML = store === localStore
        ? "Enter a name above to mark lectures for " + esc(activeChapter.name) + ". Shared storage is unavailable, so picks stay local to this browser."
        : "Enter a name above to mark lectures for " + esc(activeChapter.name) + ". Counts are public; picks need a name.";
      return;
    }

    const picks = n + " pick" + (n === 1 ? "" : "s");
    statusEl.innerHTML = store === localStore
      ? "<b>" + esc(userName) + "</b> &mdash; " + picks +
        " saved in this browser only (demo mode, nothing is shared)."
      : "<b>" + esc(userName) + "</b> &mdash; " + picks +
        " saved for " + esc(activeChapter.name) + ". Enter the same name on any browser to update them.";
  }

  async function toggleVote(id, want){
    if (!activeChapter) return;
    if (!userId || pending.has(id)){
      paintRow(id);
      if (!userId) toast("Enter your name first.");
      return;
    }
    if (mine.has(id) === want) return;

    const had = !want;
    pending.add(id);

    if (want) mine.add(id); else mine.delete(id);
    counts[id] = Math.max(0, (counts[id] || 0) + (want ? 1 : -1));
    paintRow(id);
    paintSpeakerTallies();
    updateStatus();

    let sessionReset = false;
    try {
      await store.setVote(id, want);
    } catch (err){
      if (had) mine.add(id); else mine.delete(id);
      counts[id] = Math.max(0, (counts[id] || 0) + (want ? -1 : 1));
      const msg = err && err.message ? err.message : "Please try again.";
      if (/unknown voter/i.test(msg)){
        sessionReset = true;
        try { await store.signOut(); } catch (e){}
        try { await store.refresh(); } catch (e){}
        toast("Your voter record was reset by a chapter admin. Please sign in again.", 4500);
      } else {
        toast("Could not save that pick. " + msg);
      }
    } finally {
      pending.delete(id);
      if (sessionReset){
        render();
        updateStatus();
        loadNameSuggestions();
      } else {
        try { await store.refreshSpeakerTallies(); } catch (e){}
        paintRow(id);
        paintSpeakerTallies();
        updateStatus();
        if (onlyMineEl && onlyMineEl.checked) render();
      }
    }
  }

  function render(){
    const isChapter = !!activeChapter;
    const term = q.value.trim().toLowerCase();
    const a = availSel.value;
    const picked = selectedThemes();
    const pickedSet = new Set(picked);
    const onlyMine = isChapter && onlyMineEl && onlyMineEl.checked;

    const view = ROWS.filter(function(r){
      if (a && r[3] !== a) return false;
      if (picked.length && !pickedSet.has(r[2])) return false;
      if (onlyMine && !mine.has(r[5])) return false;
      if (term && (r[0] + " " + r[1] + " " + r[2] + " " + r[3] + " " + r[4]).toLowerCase().indexOf(term) < 0) return false;
      return true;
    });

    view.sort(function(x, y){
      if (isChapter && sortKey === 5){
        const d = (counts[x[5]] || 0) - (counts[y[5]] || 0);
        if (d) return d * sortDir;
        return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0;
      }
      const A = x[sortKey].toLowerCase(), B = y[sortKey].toLowerCase();
      if (A < B) return -sortDir;
      if (A > B) return sortDir;
      return 0;
    });

    lastView = view;

    const speakers = new Set(view.map(function(r){ return r[1]; }));
    const colSpan = isChapter ? 7 : 5;

    if (view.length === 0){
      tb.innerHTML = "<tr><td colspan='" + colSpan + "' class='empty'>No lectures match the current filters.</td></tr>";
      rowRefs = Object.create(null);
    } else if (isChapter){
      tb.innerHTML = view.map(function(r){
        const id = r[5];
        const on = mine.has(id);
        const n = counts[id] || 0;
        return "<tr data-id='" + id + "'" + (on ? " class='mine'" : "") + ">" +
          "<td class='pick'><input type='checkbox' data-id='" + id + "'" +
            (on ? " checked" : "") + (userId ? "" : " disabled") +
            " aria-label='Mark this lecture as one I would attend'></td>" +
          "<td class='votes'><span class='n" + (n ? "" : " zero") + "'>" + n + "</span></td>" +
          "<td>" + esc(r[0]) +
          "</td><td class='speaker'><div class='spk'><span class='spk-name'>" + esc(r[1]) +
            "</span><span class='spk-votes'></span></div>" +
          "</td><td>" + esc(r[2]) +
          "</td><td class='avail " + (r[3] === "No" ? "no" : "yes") + "'>" + esc(r[3]) +
          "</td><td class='notes'>" + esc(r[4]) + "</td></tr>";
      }).join("");

      rowRefs = Object.create(null);
      Array.prototype.forEach.call(tb.querySelectorAll("tr[data-id]"), function(tr){
        const id = tr.getAttribute("data-id");
        rowRefs[id] = {
          tr: tr,
          cb: tr.querySelector("input[type=checkbox]"),
          count: tr.querySelector("td.votes .n")
        };
      });
    } else {
      tb.innerHTML = view.map(function(r){
        return "<tr>" +
          "<td>" + esc(r[0]) +
          "</td><td class='speaker'>" + esc(r[1]) +
          "</td><td>" + esc(r[2]) +
          "</td><td class='avail " + (r[3] === "No" ? "no" : "yes") + "'>" + esc(r[3]) +
          "</td><td class='notes'>" + esc(r[4]) + "</td></tr>";
      }).join("");
      rowRefs = Object.create(null);
    }

    countEl.textContent = view.length + " lectures, " + speakers.size + " speakers (of " + ROWS.length + " total)";

    themeCount.textContent = picked.length + " of " + THEMES.length + " selected";
    if (picked.length === 0){
      themeSummary.textContent = "Themes: all";
    } else if (picked.length === 1){
      themeSummary.textContent = "Theme: " + picked[0];
    } else {
      themeSummary.textContent = "Themes: " + picked.length + " selected";
    }

    document.querySelectorAll("thead th").forEach(function(th){
      const arrow = th.querySelector(".arrow");
      if (!arrow) return;
      const active = +th.dataset.k === sortKey;
      if (active && sortKey === 5){
        arrow.textContent = sortDir === 1 ? "\u2191" : "\u2193";
      } else {
        arrow.textContent = active ? (sortDir === 1 ? "A-Z" : "Z-A") : "";
      }
    });

    if (isChapter) paintSpeakerTallies();
  }

  /* --- shareable search link: #<search terms> --- */
  // Reads the URL fragment as a search term. Returns null when there is no
  // fragment, so an ordinary visit leaves the search box untouched.
  function searchFromHash(){
    const raw = window.location.hash.replace(/^#/, "");
    if (!raw) return null;
    try {
      return decodeURIComponent(raw).replace(/\+/g, " ").trim();
    } catch (e){
      return raw.replace(/\+/g, " ").trim();
    }
  }

  // Fills the search box from the URL fragment. Returns true when the
  // fragment carried a term.
  function applySearchFromHash(){
    const term = searchFromHash();
    if (term === null) return false;
    q.value = term;
    return true;
  }

  // Keeps the address bar shareable: typing a search rewrites the fragment
  // with replaceState, so no extra history entries pile up.
  function syncHashToSearch(){
    const term = q.value.trim();
    try {
      if (term){
        window.history.replaceState(null, "", "#" + encodeURIComponent(term));
      } else if (window.location.hash){
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
    } catch (e){}
  }

  function bindCommonEvents(){
    document.querySelectorAll("thead th").forEach(function(th){
      if (!th.dataset.k) return;
      th.addEventListener("click", function(){
        const k = +th.dataset.k;
        if (k === sortKey){ sortDir *= -1; } else { sortKey = k; sortDir = (k === 5 ? -1 : 1); }
        render();
      });
    });

    document.getElementById("allThemes").addEventListener("click", function(){
      themeList.querySelectorAll("input").forEach(function(cb){ cb.checked = true; });
      render();
    });

    document.getElementById("noThemes").addEventListener("click", function(){
      themeList.querySelectorAll("input").forEach(function(cb){ cb.checked = false; });
      render();
    });

    document.addEventListener("click", function(e){
      if (themeBox.open && !themeBox.contains(e.target)) themeBox.open = false;
    });

    [q, availSel].forEach(function(el){ el.addEventListener("input", render); });

    q.addEventListener("input", syncHashToSearch);

    // A new #fragment pasted into this tab re-runs the search.
    window.addEventListener("hashchange", function(){
      if (applySearchFromHash()) render();
    });

    document.getElementById("csv").addEventListener("click", function(){
      const c = function(v){ return '"' + String(v).replace(/"/g, '""') + '"'; };
      const rows = lastView.length ? lastView : [];
      const header = activeChapter
        ? ["Lecture","Speaker","Theme","Available","Availability Notes","Votes","My Pick"]
        : ["Lecture","Speaker","Theme","Available","Availability Notes"];
      const lines = [header.map(c).join(",")];
      rows.forEach(function(r){
        const cols = activeChapter
          ? [r[0], r[1], r[2], r[3], r[4], counts[r[5]] || 0, mine.has(r[5]) ? "Yes" : ""]
          : [r[0], r[1], r[2], r[3], r[4]];
        lines.push(cols.map(c).join(","));
      });
      const blob = new Blob(["\ufeff" + lines.join("\r\n")], {type:"text/csv;charset=utf-8;"});
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = activeChapter
        ? "ti-speakers-spring-2027-" + activeChapter.slug + ".csv"
        : "ti-speakers-spring-2027-filtered.csv";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(function(){ URL.revokeObjectURL(url); }, 1000);
    });
  }

  async function loadNameSuggestions(){
    if (!activeChapter || !store) return;
    try {
      const names = await store.nameSuggestions();
      const dl = document.getElementById("nameOptions");
      if (!dl) return;
      dl.innerHTML = names.map(function(n){
        return "<option value='" + escAttr(n) + "'></option>";
      }).join("");
    } catch (e){}
  }

  function bindVotingEvents(){
    tb.addEventListener("change", function(e){
      const cb = e.target;
      if (!cb.matches || !cb.matches("input[type=checkbox][data-id]")) return;
      toggleVote(cb.getAttribute("data-id"), cb.checked);
    });

    onlyMineEl.addEventListener("change", render);

    refreshBtn.addEventListener("click", async function(){
      refreshBtn.disabled = true;
      try {
        await store.refresh();
        render();
        updateStatus();
      } catch (err){
        toast("Could not refresh counts.");
      } finally {
        refreshBtn.disabled = false;
      }
    });

    async function doSignIn(){
      const name = normalizeName(nameInput.value);
      if (name.length < 2){
        toast("Please enter a name of at least two characters.");
        nameInput.focus();
        return;
      }
      signInBtn.disabled = true;
      try {
        const stored = await store.signIn(name);
        nameInput.value = "";
        render();
        updateStatus();
        loadNameSuggestions();
        toast("Signed in to " + activeChapter.name + " as " + stored + ".");
      } catch (err){
        toast("Could not sign in. " + (err && err.message ? err.message : "Please try again."));
      } finally {
        signInBtn.disabled = false;
      }
    }

    signInBtn.addEventListener("click", doSignIn);
    nameInput.addEventListener("keydown", function(e){
      if (e.key === "Enter"){ e.preventDefault(); doSignIn(); }
    });

    signOutBtn.addEventListener("click", async function(){
      try { await store.signOut(); } catch (e){}
      render();
      updateStatus();
      nameInput.focus();
    });
  }

  /* --- chapter admin modal --- */
  function adminSessionKey(){
    return chapterKey("ti-admin-passcode-v1");
  }

  function clearAdminSession(loginError){
    adminPasscode = "";
    adminVoters = [];
    adminConfirmVoterId = null;
    ssRemove(adminSessionKey());
    if (adminPassInput) adminPassInput.value = "";
    if (adminClearConfirm) adminClearConfirm.value = "";
    if (adminVoterFilter) adminVoterFilter.value = "";
    if (adminPanelMsg){
      adminPanelMsg.textContent = "";
      adminPanelMsg.className = "admin-msg";
    }
    if (adminSignInView) adminSignInView.hidden = false;
    if (adminPanelView) adminPanelView.hidden = true;
    if (adminLoginErr) adminLoginErr.textContent = loginError || "";
    updateAdminClearButton();
  }

  function setAdminPanelMessage(msg, isError){
    if (!adminPanelMsg) return;
    adminPanelMsg.textContent = msg || "";
    adminPanelMsg.className = "admin-msg" + (isError ? " err" : "");
  }

  function updateAdminClearButton(){
    if (!adminClearBtn || !adminClearConfirm || !activeChapter) return;
    const typed = adminClearConfirm.value.trim().toLowerCase();
    adminClearBtn.disabled = adminBusy || typed !== activeChapter.slug;
  }

  function setAdminBusy(busy){
    adminBusy = busy;
    if (adminLoginBtn) adminLoginBtn.disabled = busy;
    if (adminRefreshBtn) adminRefreshBtn.disabled = busy;
    if (adminSignOutBtn) adminSignOutBtn.disabled = busy;
    updateAdminClearButton();
    renderAdminVoters();
  }

  function renderAdminVoters(){
    if (!adminVoterList || !adminVoterSummary) return;

    const totalVotes = adminVoters.reduce(function(sum, v){
      return sum + (Number(v.vote_count) || 0);
    }, 0);
    adminVoterSummary.textContent =
      adminVoters.length + " voter" + (adminVoters.length === 1 ? "" : "s") + ", " +
      totalVotes + " vote" + (totalVotes === 1 ? "" : "s");

    const term = adminVoterFilter ? adminVoterFilter.value.trim().toLowerCase() : "";
    const filtered = term
      ? adminVoters.filter(function(v){ return String(v.name || "").toLowerCase().indexOf(term) >= 0; })
      : adminVoters;

    if (adminVoters.length === 0){
      adminVoterList.innerHTML = "<div class='admin-empty'>No voters in this chapter yet.</div>";
      return;
    }
    if (filtered.length === 0){
      adminVoterList.innerHTML = "<div class='admin-empty'>No voters match that filter.</div>";
      return;
    }

    adminVoterList.innerHTML = filtered.map(function(v){
      const id = String(v.id);
      const count = Number(v.vote_count) || 0;
      const votesLabel = count + " vote" + (count === 1 ? "" : "s");
      const confirming = adminConfirmVoterId === id;
      const disabledAttr = adminBusy ? " disabled" : "";

      const actions = confirming
        ? "<div class='admin-row-actions'>" +
            "<button type='button' class='btn-danger' data-admin-action='confirm-remove' data-voter-id='" + escAttr(id) + "'" + disabledAttr + ">Confirm delete</button>" +
            "<button type='button' data-admin-action='cancel-remove' data-voter-id='" + escAttr(id) + "'" + disabledAttr + ">Cancel</button>" +
          "</div>"
        : "<div class='admin-row-actions'>" +
            "<button type='button' class='btn-danger-subtle' data-admin-action='ask-remove' data-voter-id='" + escAttr(id) + "'" + disabledAttr + ">Remove</button>" +
          "</div>";

      return "<div class='admin-voter-row" + (confirming ? " confirming" : "") + "'>" +
        "<div class='admin-voter-info'>" +
          "<span class='admin-voter-name'>" + esc(v.name) + "</span>" +
          "<span class='admin-voter-votes'>" + esc(votesLabel) + "</span>" +
        "</div>" +
        actions +
      "</div>";
    }).join("");
  }

  async function loadAdminVoters(passcode, silent){
    if (!store) return false;
    setAdminBusy(true);
    if (!silent) setAdminPanelMessage("", false);
    if (adminLoginErr) adminLoginErr.textContent = "";

    try {
      const voters = await store.adminListVoters(passcode);
      adminPasscode = passcode;
      ssSetRaw(adminSessionKey(), passcode);
      adminVoters = voters;
      adminConfirmVoterId = null;
      adminSignInView.hidden = true;
      adminPanelView.hidden = false;
      renderAdminVoters();
      updateAdminClearButton();
      return true;
    } catch (err){
      const msg = err && err.message ? err.message : "Could not verify passcode.";
      if (err && err.isAuthError){
        clearAdminSession(msg);
      } else if (adminPasscode){
        setAdminPanelMessage(msg, true);
      } else if (adminLoginErr){
        adminLoginErr.textContent = msg;
      }
      return false;
    } finally {
      setAdminBusy(false);
    }
  }

  async function openAdminDialog(){
    if (!adminDialog || !activeChapter) return;
    adminConfirmVoterId = null;
    if (adminClearConfirm) adminClearConfirm.value = "";
    updateAdminClearButton();

    if (typeof adminDialog.showModal === "function"){
      if (!adminDialog.open) adminDialog.showModal();
    } else {
      adminDialog.setAttribute("open", "");
    }

    const saved = adminPasscode || ssGetRaw(adminSessionKey()) || "";
    if (saved){
      const ok = await loadAdminVoters(saved, true);
      if (ok) return;
    } else {
      clearAdminSession("");
    }

    if (adminPassInput) adminPassInput.focus();
  }

  function closeAdminDialog(){
    if (!adminDialog) return;
    adminConfirmVoterId = null;
    if (adminClearConfirm) adminClearConfirm.value = "";
    updateAdminClearButton();
    if (typeof adminDialog.close === "function" && adminDialog.open){
      adminDialog.close();
    } else {
      adminDialog.removeAttribute("open");
    }
  }

  function bindAdminEvents(){
    if (!adminOpenBtn || !adminDialog) return;

    adminOpenBtn.addEventListener("click", openAdminDialog);
    adminCloseBtn.addEventListener("click", closeAdminDialog);

    adminDialog.addEventListener("click", function(e){
      if (e.target === adminDialog) closeAdminDialog();
    });

    adminLoginForm.addEventListener("submit", async function(e){
      e.preventDefault();
      if (adminBusy) return;
      const pass = adminPassInput.value;
      if (!pass){
        adminLoginErr.textContent = "Please enter the chapter admin passcode.";
        adminPassInput.focus();
        return;
      }
      const ok = await loadAdminVoters(pass, false);
      if (ok){
        adminPassInput.value = "";
      } else {
        adminPassInput.select();
      }
    });

    adminRefreshBtn.addEventListener("click", async function(){
      if (adminBusy || !adminPasscode) return;
      const ok = await loadAdminVoters(adminPasscode, false);
      if (ok) setAdminPanelMessage("Voter list refreshed.", false);
    });

    adminSignOutBtn.addEventListener("click", function(){
      clearAdminSession("");
      toast("Signed out of chapter admin.");
      if (adminPassInput) adminPassInput.focus();
    });

    adminVoterFilter.addEventListener("input", renderAdminVoters);

    adminVoterList.addEventListener("click", async function(e){
      const btn = e.target.closest ? e.target.closest("button[data-admin-action]") : null;
      if (!btn || adminBusy) return;
      const action = btn.getAttribute("data-admin-action");
      const voterId = btn.getAttribute("data-voter-id");
      if (!voterId) return;

      if (action === "ask-remove"){
        adminConfirmVoterId = voterId;
        setAdminPanelMessage("", false);
        renderAdminVoters();
        return;
      }
      if (action === "cancel-remove"){
        adminConfirmVoterId = null;
        renderAdminVoters();
        return;
      }
      if (action === "confirm-remove"){
        if (!adminPasscode) return;
        setAdminBusy(true);
        setAdminPanelMessage("", false);
        try {
          const result = await store.adminRemoveVoter(adminPasscode, voterId);
          adminConfirmVoterId = null;
          if (userId && userId === voterId){
            await store.signOut();
          }
          await store.refresh();
          render();
          updateStatus();
          loadNameSuggestions();

          adminVoters = await store.adminListVoters(adminPasscode);
          renderAdminVoters();

          const deletedVotes = Number(result.deleted_votes) || 0;
          const summary = "Removed " + result.voter_name + " (" + deletedVotes + " vote" + (deletedVotes === 1 ? "" : "s") + ").";
          setAdminPanelMessage(summary, false);
          toast(summary);
        } catch (err){
          const msg = err && err.message ? err.message : "Could not remove voter.";
          if (err && err.isAuthError){
            clearAdminSession(msg);
          } else {
            setAdminPanelMessage(msg, true);
          }
        } finally {
          setAdminBusy(false);
        }
      }
    });

    adminClearConfirm.addEventListener("input", updateAdminClearButton);

    adminClearBtn.addEventListener("click", async function(){
      if (adminBusy || !adminPasscode || !activeChapter) return;
      if (adminClearConfirm.value.trim().toLowerCase() !== activeChapter.slug) return;

      setAdminBusy(true);
      setAdminPanelMessage("", false);
      try {
        const result = await store.adminClearChapter(adminPasscode);
        adminClearConfirm.value = "";
        adminConfirmVoterId = null;
        if (userId){
          await store.signOut();
        }
        await store.refresh();
        render();
        updateStatus();
        loadNameSuggestions();

        adminVoters = await store.adminListVoters(adminPasscode);
        renderAdminVoters();

        const dv = Number(result.deleted_voters) || 0;
        const dc = Number(result.deleted_votes) || 0;
        const summary = "Removed " + dv + " voter" + (dv === 1 ? "" : "s") + " and " + dc + " vote" + (dc === 1 ? "" : "s") + " from " + activeChapter.name + ".";
        setAdminPanelMessage(summary, false);
        toast(summary, 4200);
      } catch (err){
        const msg = err && err.message ? err.message : "Could not clear chapter votes.";
        if (err && err.isAuthError){
          clearAdminSession(msg);
        } else {
          setAdminPanelMessage(msg, true);
        }
      } finally {
        setAdminBusy(false);
      }
    });
  }

  /* --- boot --- */
  (async function boot(){
    try {
      await loadConfig();
    } catch (err){
      const app = document.getElementById("app");
      if (app){
        app.innerHTML = "<div class='status err'>Could not load chapter configuration from " +
          esc(CONFIG_URL) + " (" + esc(err && err.message ? err.message : "unknown error") + ").</div>";
      }
      return;
    }

    const detectedSlug = detectChapterSlug();
    if (isChapterShell){
      const match = chapters.find(function(ch){ return ch.slug === detectedSlug; });
      if (!match){
        const bad = detectedSlug || "";
        window.location.replace(BASE + (bad ? "?invalid_chapter=" + encodeURIComponent(bad) : "?invalid_chapter=1"));
        return;
      }
      activeChapter = match;
      document.title = activeChapter.name + " - Thomistic Institute Speaker Menu";
    } else {
      const params = new URLSearchParams(window.location.search);
      if (params.has("invalid_chapter")){
        invalidChapterNotice = (params.get("invalid_chapter") || "").trim();
        try {
          window.history.replaceState(null, "", window.location.pathname + window.location.hash);
        } catch (e){}
      }
      activeChapter = null;
      document.title = "Thomistic Institute US Speaker Menu - Full Lecture Index";
    }

    mountShell();

    const loaded = await loadLectures();
    if (!loaded) return;
    buildThemes();

    if (activeChapter){
      const live = CONFIG.mode === "supabase" && CONFIG.supabaseUrl && CONFIG.supabaseKey;
      store = live ? supaStore : localStore;
      refreshBtn.hidden = !live;

      try {
        await store.init();
      } catch (err){
        store = localStore;
        try { await store.init(); } catch (e){}
        toast("Shared storage unavailable \u2014 picks are being saved in this browser only.");
      }
    }

    applySearchFromHash();
    booted = true;
    render();
    updateStatus();

    if (activeChapter){
      if (!userId && nameInput) nameInput.focus();
      loadNameSuggestions();
    } else if (invalidChapterNotice){
      const msg = invalidChapterNotice === "1"
        ? "That subdomain is not a valid chapter."
        : "\u201c" + invalidChapterNotice + "\u201d is not a valid chapter.";
      toast(msg, 5000);
    }
  })();
})();

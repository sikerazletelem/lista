// Napi „Ma” kártya a telefonon, a Jegyzet blokkjai alatt.
//
// A válaszok a telefonon maradnak (localStorage, az utolsó 14 nap), és titkosítva felmennek a
// users/{uid}/days/{nap} dokumentumba. Visszaolvasni a telefon nem tudja (nincs privát kulcsa):
// a Kiértékelő fésüli össze a laptopon beírtakkal, kérdésenként mindig a később módosított számít
// (at: { mező: időbélyeg }).
// A laptopon beírt válaszok a users/{uid}/daysync/{nap} dokumentumokból jönnek vissza, a
// vásárlási lista kulcsával titkosítva (a kulcsot a vasarlas.js adja át: setKey). Ugyanígy,
// kérdésenként a később módosított számít.
// anchor = horgonymondat („Mire fogsz emlékezni a mai napból?”), szabad szöveg, nem kötelező.
const Napi = (() => {
  const KEY = "hid-napi", PENDING = "hid-napi-pending", HIDE = "hid-napi-heti-rejtve", KEEP_DAYS = 14;
  const PLAN = [["igen", "igen"], ["reszben", "részben"], ["nem", "nem"]];
  // A „Mi vitte el?” válaszai fiókonként a Kiértékelőből jönnek (sched/config tooks); addig ez a négy.
  const TOOK = [["tarsas", "társasidő"], ["faradtsag", "fáradtság"], ["tuloras", "túlóra"], ["egyeb", "egyéb"]];
  const tookConf = () => {
    const c = typeof HetiTerv !== "undefined" ? HetiTerv.config() : null;
    const t = c && c.tooks ? c.tooks.filter((x) => !x.hidden && x.label.trim()) : [];
    return t.length ? t.map((x) => [esc(x.id), esc(x.label)]) : TOOK;
  };
  const ENERGY = [[1, "1"], [2, "2"], [3, "3"], [4, "4"], [5, "5"]];
  // A területek nevei fiókonként a Kiértékelőből jönnek (hetiterv.js, sched/config). Amíg nincsenek
  // meg, a „Rutinok” és a „Nyitott irányok” kimarad. kind: open = nyitva tartott (nyitott irány), a többi
  // (routine, collect) a rutinok közé kerül; régebbi config-ban nincs kind, akkor minden terület oda.
  const areaConf = () => {
    const c = typeof HetiTerv !== "undefined" ? HetiTerv.config() : null;
    return c ? c.areas.filter((a) => !a.hidden) : [];
  };
  // A kapcsolati irányok (a steps mezőbe kerül, amelyik felé aznap volt lépés).
  const relConf = () => {
    const c = typeof HetiTerv !== "undefined" ? HetiTerv.config() : null;
    return c ? c.relations.filter((r) => !r.hidden) : [];
  };
  // A napi állapotok fiókonként a Kiértékelőből jönnek (sched/config rests); amíg nincsenek meg,
  // a felajánlott alap négy.
  const REST = [["pihenes", "Feltöltődtem"], ["dolgoztam", "Dolgoztam"], ["tulsok", "Túl sok volt"], ["menekules", "Elkerültem valamit"]];
  const restConf = () => {
    const c = typeof HetiTerv !== "undefined" ? HetiTerv.config() : null;
    const r = c && c.rests ? c.rests.filter((x) => !x.hidden) : [];
    return r.length ? r.map((x) => [esc(x.id), esc(x.label)]) : REST;
  };
  const MULTI = ["took", "areas", "steps", "cost"];

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  // Helyi dátum (nem UTC), hogy éjfél után se a tegnapi napra írjon.
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const today = () => ymd(new Date());
  const yesterday = () => { const d = new Date(); d.setDate(d.getDate() - 1); return ymd(d); };
  const short = (s) => new Date(s + "T00:00:00").toLocaleDateString("hu-HU", { month: "short", day: "numeric" });
  let yest = false; // a „Tegnap” fül van kiválasztva
  const curDay = () => (yest ? yesterday() : today());

  const read = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) || def; } catch (e) { return def; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  function saveAll(all) {
    const cut = new Date(); cut.setDate(cut.getDate() - KEEP_DAYS);
    const cutoff = ymd(cut);
    Object.keys(all).forEach((d) => { if (d < cutoff) delete all[d]; });
    write(KEY, all);
  }
  const pending = () => read(PENDING, []);
  const setPending = (list) => write(PENDING, Array.from(new Set(list)));

  function set(f, raw) {
    const d = curDay(), all = read(KEY, {});
    const e = all[d] || { at: {} };
    const v = f === "energy" ? Number(raw) : raw;
    if (MULTI.includes(f)) { const cur = e[f] || []; e[f] = cur.includes(v) ? cur.filter((x) => x !== v) : cur.concat([v]); }
    else e[f] = e[f] === v ? null : v; // újra koppintva törlődik
    e.at = Object.assign({}, e.at, { [f]: Date.now() });
    all[d] = e;
    saveAll(all);
    setPending(pending().concat([d]));
    render();
    schedule(d);
  }
  // Szöveges válasz (horgonymondat): gépelés közben nem rajzoljuk újra a kártyát, hogy a
  // billentyűzet ne csukódjon be; a felküldés a szokásos kis késleltetéssel megy.
  function setText(f, raw) {
    const d = curDay(), all = read(KEY, {});
    const e = all[d] || { at: {} };
    e[f] = String(raw).trim() ? String(raw).slice(0, 300) : null;
    e.at = Object.assign({}, e.at, { [f]: Date.now() });
    all[d] = e;
    saveAll(all);
    setPending(pending().concat([d]));
    renderStatus();
    schedule(d);
  }

  // ---------- a laptopon beírt válaszok visszaolvasása (daysync) ----------
  let key = null, unsub = null, watching = null;
  const logged = () => typeof Sync !== "undefined" && Sync.isLoggedIn();
  const typing = () => { const a = document.activeElement; return a && a.dataset && a.dataset.napiText != null; };
  function stop() { if (unsub) { unsub(); unsub = null; } watching = null; }
  function watch() {
    if (!key || !logged() || watching === Sync.uid()) return;
    stop();
    watching = Sync.uid();
    unsub = Sync.db().collection("users").doc(Sync.uid()).collection("daysync").onSnapshot(async (snap) => {
      const all = read(KEY, {});
      let changed = false;
      for (const ch of snap.docChanges()) {
        if (ch.type === "removed") continue;
        let r;
        try { r = await HidCrypto.openObj(key, ch.doc.data().blob); } catch (e) { continue; } // sérült: kihagyjuk
        const d = ch.doc.id, e = all[d] || { at: {} }, rat = (r && r.at) || {};
        Object.keys(rat).forEach((f) => {
          if (rat[f] > ((e.at && e.at[f]) || -1)) { e[f] = r[f] ?? null; e.at = Object.assign({}, e.at, { [f]: rat[f] }); changed = true; }
        });
        all[d] = e;
      }
      if (!changed) return;
      saveAll(all);
      if (!typing()) render();
    }, () => { watching = null; });
  }
  function setKey(k) { key = k; if (k) watch(); else stop(); }
  function onAuth(state) { if (state && state.loggedIn) watch(); else stop(); }

  // Felküldés: kis késleltetéssel (több gyors koppintás egy írás), sorban egymás után,
  // hogy egy régebbi állapot ne írhassa felül az újabbat.
  const timers = {};
  let chain = Promise.resolve();
  function schedule(d) {
    clearTimeout(timers[d]);
    timers[d] = setTimeout(() => { chain = chain.then(() => pushNow(d)); }, 800);
  }
  async function pushNow(d) {
    if (typeof Sync === "undefined") return renderStatus();
    const e = read(KEY, {})[d];
    if (!e) { setPending(pending().filter((x) => x !== d)); return renderStatus(); }
    const ts = Math.max(0, ...Object.values(e.at || {}));
    const ok = await Sync.putEncrypted("days", d, Object.assign({ date: d }, e), ts).catch(() => false);
    const now = read(KEY, {})[d];
    const unchanged = now && Math.max(0, ...Object.values(now.at || {})) === ts;
    if (ok && unchanged) setPending(pending().filter((x) => x !== d));
    renderStatus();
  }
  function flush() { pending().forEach((d) => { chain = chain.then(() => pushNow(d)); }); }

  function renderStatus() {
    const el = $("#napi-status");
    if (!el) return;
    const logged = typeof Sync !== "undefined" && Sync.isLoggedIn();
    const n = pending().length;
    el.textContent = !logged ? "Csak a telefonon — a Kiértékelőbe bejelentkezés után kerül át."
      : n ? "Felküldésre vár…" : "Felküldve, titkosítva.";
  }

  function heti() {
    const el = $("#heti");
    if (!el) return;
    const dow = new Date().getDay();
    const sunday = dow === 0 ? today() : dow === 1 ? yesterday() : null; // vasárnap reggeltől hétfő estig nyitva
    // Új fiók, ami vasárnap indult: arról az egy napról nem készül kiértékelés.
    const none = typeof HetiTerv !== "undefined" && HetiTerv.noReport() === sunday;
    const show = sunday && !none && read(HIDE, null) !== sunday;
    el.innerHTML = show
      ? `<div class="heti"><span>Nyitva a heti kiértékelés.</span><a href="kiertekelo/">Megnyitás</a><button data-napi-hide="${sunday}" aria-label="Elrejtés">×</button></div>`
      : "";
  }

  function render() {
    const el = $("#napi");
    if (!el) return;
    if (typing()) return renderStatus(); // a horgonymondat gépelése közben ne csukódjon be a billentyűzet
    const d = curDay(), e = read(KEY, {})[d] || {};
    const has = (f, v) => (e[f] || []).includes(v);
    const opts = (f, list, isOn) => `<div class="opts">${list.map(([v, l]) => {
      const on = isOn(v);
      return `<button class="opt${on ? " on" : ""}" data-napi="${f}" data-v="${v}" aria-pressed="${on}">${l}</button>`;
    }).join("")}</div>`;
    const one = (f) => (v) => e[f] === v, many = (f) => (v) => has(f, v);
    const q = (label, body) => `<div class="q"><div class="q-l">${label}</div>${body}</div>`;
    const miss = e.plan === "reszben" || e.plan === "nem";
    const group = (f, list) => (list.length ? opts(f, list.map((a) => [esc(a.id), esc(a.label)]), many(f)) : "");
    const areas = areaConf(), routines = areas.filter((a) => a.kind !== "open"), open = areas.filter((a) => a.kind === "open"), rels = relConf();
    el.innerHTML = `
      <section class="block napi">
        <div class="bhead"><h2>Napi kártya</h2>
          <div class="daypick">${[[false, "Ma", today()], [true, "Tegnap", yesterday()]].map(([y, l, dd]) =>
            `<button class="${yest === y ? "on" : ""}" data-napi-day="${y ? 1 : 0}">${l} · ${short(dd)}</button>`).join("")}</div></div>
        <div class="napi-b">
          ${q("Ment a terv szerint a nap?", opts("plan", PLAN, one("plan")))}
          ${miss ? q("Mi vitte el?", opts("took", tookConf(), many("took"))) : ""}
          ${q("Energia ma <span>(1 = kimerült, 5 = tele)</span>", opts("energy", ENERGY, (v) => e.energy === v))}
          ${routines.length ? q("Rutinok <span>(amire érdemi idő ment)</span>", group("areas", routines)) : ""}
          ${open.length || rels.length ? q("Nyitott irányok <span>(ami felé tettél valamit)</span>", `<div class="opts-pair">${group("areas", open)}${group("steps", rels)}</div>`) : ""}
          ${q("Napi állapot", opts("rest", restConf(), one("rest")))}
          ${q(`Mire fogsz emlékezni ${yest ? "a tegnapi" : "a mai"} napból?`, `<textarea class="anchor" data-napi-text="anchor" rows="2" maxlength="300" aria-label="Horgonymondat">${esc(e.anchor || "")}</textarea>`)}
          <div class="napi-status" id="napi-status"></div>
        </div>
      </section>`;
    renderStatus();
  }

  document.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-napi],[data-napi-day],[data-napi-hide]");
    if (!b) return;
    if (b.dataset.napiHide) { write(HIDE, b.dataset.napiHide); heti(); return; }
    if (b.dataset.napiDay != null) { yest = b.dataset.napiDay === "1"; render(); return; }
    set(b.dataset.napi, b.dataset.v);
  });
  document.addEventListener("input", (ev) => {
    const t = ev.target;
    if (t.dataset && t.dataset.napiText) setText(t.dataset.napiText, t.value);
  });
  // Gépelés után pótoljuk a közben kimaradt újrarajzolást (pl. a gépről érkezett válaszokat).
  document.addEventListener("focusout", (ev) => {
    if (ev.target.dataset && ev.target.dataset.napiText) setTimeout(() => { if (!typing()) render(); }, 0);
  });
  // Ha az app egész nap nyitva marad, éjfél után a „Ma” már a következő nap legyen.
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { if (!typing()) render(); heti(); watch(); } });
  window.addEventListener("online", () => { flush(); watch(); });

  return { render, heti, flush, setKey, onAuth };
})();
Napi.render();
Napi.heti();

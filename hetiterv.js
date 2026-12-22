// A heti terv a telefonon (legfelül): csak a mai sor, az egész hét egy koppintásra nyílik.
//
// A Kiértékelő (laptop) írja a users/{uid}/sched dokumentumokat a vásárlási listáéval azonos
// lista-kulccsal titkosítva: {hétfő} = { week, rows: [7 × { blokk, kimenet }], ifthen } (ifthen: a hét ha–akkor terve, kész mondat, vagy üres),
// vaz = { vaz, note, auto, noReport } (auto: az automatikus heti tételek, app.js; noReport: új fióknál az a vasárnap, amiről nem készül heti kiértékelés),
// config = { blocks[{id, label, color, hidden}], areas[{id, label, kind, social, hidden}], relations[{id, label, hidden}], rests[{id, label, hidden}], tooks[{id, label, hidden}] } (a fiók nevei:
// ebből rajzol az app.js és a napi.js; az utoljára kapott marad meg, offline is).
// Itt csak olvassuk. A kulcsot a vasarlas.js adja át (setKey), a fő kulcs nem kerül a telefonra.
// Offline is látszik: a legutóbb látott terv a localStorage-ban marad.
const HetiTerv = (() => {
  const CACHE = "hid-hetiterv-cache"; // { hétfő|vaz: visszafejtett tartalom }
  const DAYS = ["Hétfő", "Kedd", "Szerda", "Csütörtök", "Péntek", "Szombat", "Vasárnap"];
  const PAUSE = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M9 5.5v13M15 5.5v13"/></svg>';

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const read = () => { try { return JSON.parse(localStorage.getItem(CACHE)) || {}; } catch (e) { return {}; } };
  const write = (v) => { try { localStorage.setItem(CACHE, JSON.stringify(v)); } catch (e) {} };
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const dow = (d) => (d.getDay() + 6) % 7; // 0 = hétfő
  const monday = (d) => { const m = new Date(d); m.setDate(d.getDate() - dow(d)); return ymd(m); };
  const short = (s, i) => { const d = new Date(s + "T00:00:00"); d.setDate(d.getDate() + i); return d.toLocaleDateString("hu-HU", { month: "short", day: "numeric" }); };

  let key = null, unsub = null, watching = null;
  let weekOpen = false; // az „Egész hét” csak addig marad nyitva, amíg az app előtérben van
  const logged = () => typeof Sync !== "undefined" && Sync.isLoggedIn();

  // Az e heti sorok; ha erre a hétre nincs dokumentum, a vázból.
  function rows(all, w) {
    if (all[w] && Array.isArray(all[w].rows)) return all[w].rows;
    if (all.vaz && all.vaz.vaz) return DAYS.map((_, i) => ({ blokk: all.vaz.vaz[i + 1] || "", kimenet: "" }));
    return null;
  }

  function render() {
    const el = $("#ma");
    if (!el) return;
    const all = read(), now = new Date(), w = monday(now), r = key ? rows(all, w) : null;
    if (!r) { el.innerHTML = ""; return; }
    const ifthen = all[w] && typeof all[w].ifthen === "string" ? all[w].ifthen : ""; // a hét ha–akkor terve, a mai sor fölött
    const t = dow(now), today = r[t] || {};
    // Kiesett nap (a Kiértékelőben jelölve, itt csak megjelenik): szürkés sor, szünet jel.
    const week = r.map((x, i) => {
      const cls = [i === t && "on", x.off && "off"].filter(Boolean).join(" ");
      return `<tr${cls ? ` class="${cls}"` : ""}><th>${DAYS[i]}<span>${short(w, i)}</span>${x.off ? `<span class="ma-off">${PAUSE} kiesett nap</span>` : ""}</th><td>${esc(x.blokk) || "–"}</td><td>${esc(x.kimenet) || "–"}</td></tr>`;
    }).join("");
    el.innerHTML = `
      <section class="ma">
        ${ifthen ? `<div class="ma-ha">${esc(ifthen)}</div>` : ""}
        <div class="ma-l">Ma · ${DAYS[t].toLowerCase()}${today.off ? ` <span class="ma-off">${PAUSE} kiesett nap</span>` : ""}</div>
        <div class="ma-b">${esc(today.blokk) || "Nincs megadva blokk."}</div>
        ${today.kimenet ? `<div class="ma-k"><span>Kimenet:</span> ${esc(today.kimenet)}</div>` : ""}
        <details class="ma-het"${weekOpen ? " open" : ""}><summary>Egész hét</summary>
          <table><thead><tr><th>Nap</th><th>Blokk</th><th>Kimenet</th></tr></thead><tbody>${week}</tbody></table>
          ${all.vaz && all.vaz.note ? `<p>${esc(all.vaz.note)}</p>` : ""}
        </details>
      </section>`;
  }

  function stop() { if (unsub) { unsub(); unsub = null; } watching = null; }
  function watch() {
    if (!key || !logged() || watching === Sync.uid()) return;
    stop();
    watching = Sync.uid();
    unsub = Sync.db().collection("users").doc(Sync.uid()).collection("sched").onSnapshot(async (snap) => {
      const all = read();
      for (const ch of snap.docChanges()) {
        const id = ch.doc.id;
        if (ch.type === "removed") { delete all[id]; continue; }
        try { all[id] = await HidCrypto.openObj(key, ch.doc.data().blob); } catch (e) { /* sérült: kihagyjuk */ }
      }
      // A régi hetek nem kellenek a telefonon.
      const cur = monday(new Date());
      Object.keys(all).forEach((k) => { if (k !== "vaz" && k !== "config" && k < cur) delete all[k]; });
      write(all);
      render();
      if (typeof onConfig === "function") onConfig(); // a nevek változhattak (app.js)
      if (typeof autoItems === "function") autoItems(); // az automatikus tételek listája is innen jön
    }, () => { watching = null; });
  }

  // vasarlas.js hívja: a lista-kulcs betöltésekor, párosításkor (k) és a párosítás törlésekor (null).
  function setKey(k) {
    key = k;
    if (!k) { stop(); localStorage.removeItem(CACHE); }
    else watch();
    render();
    if (typeof onConfig === "function") onConfig();
  }
  function onAuth(state) { if (state && state.loggedIn) watch(); else stop(); render(); }

  window.addEventListener("online", watch);
  document.addEventListener("toggle", (e) => { if (e.target.classList && e.target.classList.contains("ma-het")) weekOpen = e.target.open; }, true);
  // Visszatéréskor (és napváltáskor) a „Ma” sor frissül, a heti tábla pedig újra zárva indul.
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { weekOpen = false; watch(); render(); } });

  // Az automatikus tételek (app.js): csak az ép bejegyzések. Hetente ismétlődő: dow; egyszeri: date.
  function auto() {
    const v = read().vaz;
    if (!key || !v || !Array.isArray(v.auto)) return [];
    return v.auto.filter((a) => a && typeof a.key === "string" && a.key && typeof a.text === "string" && a.text.trim()
      && (a.date ? /^\d{4}-\d{2}-\d{2}$/.test(a.date) : Number.isInteger(a.dow) && a.dow >= 0 && a.dow <= 6) && Number.isInteger(a.hour) && a.hour >= 0 && a.hour <= 23);
  }

  // A fiók nevei (az utoljára kapott, ép bejegyzések), vagy null, ha még nem jött meg.
  function config() {
    const c = read().config;
    if (!c || !Array.isArray(c.blocks) || !Array.isArray(c.areas)) return null;
    const ok = (x) => x && typeof x.id === "string" && x.id && typeof x.label === "string";
    // rests: a napi állapotok (2026-12-21 óta jön; régebbi config-ban nincs, akkor null); tooks: a „Mi vitte el?” válaszai (2026-12-22 óta)
    return { blocks: c.blocks.filter(ok), areas: c.areas.filter(ok), relations: Array.isArray(c.relations) ? c.relations.filter(ok) : [], rests: Array.isArray(c.rests) ? c.rests.filter(ok) : null, tooks: Array.isArray(c.tooks) ? c.tooks.filter(ok) : null };
  }
  const paired = () => !!key;
  const noReport = () => { const v = read().vaz; return (v && v.noReport) || null; };

  return { setKey, onAuth, render, auto, config, paired, noReport };
})();

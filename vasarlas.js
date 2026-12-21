// Vásárlási lista a telefonon (a Napi kártya felett).
//
// A tételeket a laptop (Kiértékelő) és a telefon is írhatja. A users/{uid}/shop/{id} dokumentumok
// egy külön „lista-kulccsal” vannak titkosítva, amit a telefon egyszer, egy párosító kóddal kap meg.
// Ez a kulcs CSAK a vásárlási listát és a heti tervet (hetiterv.js) nyitja: a többi adatot a telefon
// továbbra sem tudja visszafejteni.
//
// Offline is működik: a lista a telefonon is megvan (localStorage), a pipák és új tételek
// várakoznak, és a net visszatérésekor felmennek. Tételenként mindig a legutolsó írás számít.
const Vasarlas = (() => {
  const CACHE = "hid-vasarlas-cache";     // { id: tétel } — a legutóbb látott lista
  const PENDING = "hid-vasarlas-pending"; // { id: változás } — még fel nem küldött módosítások
  const FIELDS = ["text", "price", "done", "doneAt", "order", "deleted"];
  const PLUS = '<svg viewBox="0 0 24 24" style="width:20px;height:20px"><path d="M12 5v14M5 12h14"/></svg>';
  const CHECK = '<svg viewBox="0 0 24 24"><path d="M5 13l4 4L19 7"/></svg>';
  const CROSS = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const read = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch (e) { return {}; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const kFmt = (n) => (Math.round(n * 10) / 10).toLocaleString("hu-HU") + "k";

  // A lista-kulcs: nem exportálható CryptoKey az IndexedDB-ben (a nyers kód nem marad meg).
  const KeyDB = {
    db() {
      return new Promise((res, rej) => {
        const r = indexedDB.open("hid-vasarlas", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("k");
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    },
    async run(mode, fn) {
      const db = await this.db();
      return new Promise((res) => { const q = fn(db.transaction("k", mode).objectStore("k")); q.onsuccess = () => res(q.result ?? null); q.onerror = () => res(null); });
    },
    get() { return this.run("readonly", (s) => s.get("key")).catch(() => null); },
    set(v) { return this.run("readwrite", (s) => s.put(v, "key")).catch(() => null); },
    clear() { return this.run("readwrite", (s) => s.delete("key")).catch(() => null); },
  };

  let key = null, keyChecked = false, unsub = null, watching = null, pushing = false, msg = "";

  // --- Párosítás (2026-12-21) ---
  // A Kiértékelő QR-kódja a telefon címét és a párosító kódot együtt hozza: …/lista/#par=KÓD.
  // A # utáni rész nem megy el a szerverre; itt azonnal kivesszük a címsorból (és az előzményből),
  // és csak erre a böngészőlapra jegyezzük meg (sessionStorage), amíg a bejelentkezés után a
  // párosítás meg nem történik. iPhone-on a kezdőképernyőre tett app külön tárolót használ, mint a
  // Safari, ezért ott a kódot a vágólapon visszük át: a Safari lemásolja, az app beilleszti.
  const PAR = "hid-par-kod";
  const ss = { get: () => { try { return sessionStorage.getItem(PAR); } catch (e) { return null; } },
    set: (v) => { try { v ? sessionStorage.setItem(PAR, v) : sessionStorage.removeItem(PAR); } catch (e) {} } };
  {
    const m = location.hash.match(/^#par=([A-Za-z0-9-]+)$/);
    if (m) { ss.set(m[1]); history.replaceState(null, "", location.pathname + location.search); }
  }
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = () => navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches);
  let iosStay = false, justPaired = false, pairing = false;
  // iPhone, Safariban, QR-kódból jött: előbb a kezdőképernyőre kell tenni, ott párosít.
  const iosHandoff = () => isIOS && !standalone() && !!ss.get() && !iosStay;
  const refreshSyncBar = () => { if (typeof refreshSync === "function") refreshSync(); };
  const logged = () => typeof Sync !== "undefined" && Sync.isLoggedIn();
  // Ugyanez a kulcs nyitja a heti tervet (hetiterv.js) és a gépen beírt napi kártyák tükrét (napi.js).
  const shareKey = (k) => {
    if (typeof HetiTerv !== "undefined") HetiTerv.setKey(k);
    if (typeof Napi !== "undefined") Napi.setKey(k);
  };
  const shopRef = () => Sync.db().collection("users").doc(Sync.uid()).collection("shop");

  function list() {
    const live = Object.values(read(CACHE)).filter((w) => !w.deleted);
    return [
      ...live.filter((w) => !w.done).sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
      ...live.filter((w) => w.done).sort((a, b) => (a.doneAt || 0) - (b.doneAt || 0)), // a kész tételek alul
    ];
  }

  // Helyi módosítás: azonnal látszik, és felküldésre vár.
  function change(id, patch) {
    const all = read(CACHE);
    const base = all[id] || { id, text: "", price: null, done: false, doneAt: null, order: 0, deleted: false };
    all[id] = Object.assign({}, base, patch, { id, updatedAt: Date.now() });
    write(CACHE, all);
    const p = read(PENDING);
    p[id] = Object.assign({}, p[id], patch);
    write(PENDING, p);
    render();
    flush();
  }

  async function flush() {
    if (pushing || !key || !logged() || !navigator.onLine) return renderStatus();
    pushing = true;
    let failed = false;
    try {
      const sent = read(PENDING);
      for (const id of Object.keys(sent)) {
        const rec = read(CACHE)[id];
        if (rec) {
          const body = {};
          FIELDS.forEach((f) => { body[f] = rec[f] ?? null; });
          const now = Date.now();
          await shopRef().doc(id).set({ updatedAt: now, blob: await HidCrypto.sealObj(key, body) });
        }
        const cur = read(PENDING); // ha közben újra módosult, az a változás várakozik tovább
        if (JSON.stringify(cur[id]) === JSON.stringify(sent[id])) { delete cur[id]; write(PENDING, cur); }
      }
    } catch (e) { failed = true; }
    pushing = false;
    renderStatus();
    if (!failed && Object.keys(read(PENDING)).length) setTimeout(flush, 300);
  }

  function stop() { if (unsub) { unsub(); unsub = null; } watching = null; }
  function watch() {
    if (!key || !logged() || watching === Sync.uid()) return;
    stop();
    watching = Sync.uid();
    unsub = shopRef().onSnapshot(async (snap) => {
      const all = read(CACHE);
      for (const ch of snap.docChanges()) {
        const id = ch.doc.id;
        if (ch.type === "removed") { delete all[id]; continue; }
        if (ch.doc.metadata.hasPendingWrites) continue; // a saját, épp küldött írásunk
        try {
          const o = await HidCrypto.openObj(key, ch.doc.data().blob);
          all[id] = Object.assign({ id }, o, { updatedAt: ch.doc.data().updatedAt }, read(PENDING)[id] || {}); // a még el nem küldött helyi változás marad
        } catch (e) { /* sérült tétel: kihagyjuk */ }
      }
      write(CACHE, all);
      render();
    }, () => { watching = null; });
  }

  async function pair(code) {
    msg = "";
    if (!logged()) { msg = "Előbb jelentkezz be (fent)."; return render(); }
    const fail = (t) => { msg = t; pairing = false; ss.set(null); render(); };
    pairing = true; render();
    let k;
    try { k = await HidCrypto.importListKey(HidCrypto.listBytes(code)); } catch (e) { return fail(e.message); }
    try {
      const snap = await Sync.db().collection("users").doc(Sync.uid()).collection("meta").doc("listkey").get();
      if (!snap.exists) return fail("A gépen még nincs bekapcsolva: Kiértékelő → Utak → Vásárlási lista → Bekapcsolás.");
      const ok = await HidCrypto.openObj(k, snap.data().check).catch(() => null);
      if (!ok || ok.ok !== "hid-vasarlas") return fail("Ez a kód nem ehhez a fiókhoz tartozik, vagy elírás van benne. Nézd meg újra a gépen (Utak → Vásárlási lista).");
    } catch (e) { msg = "Nem sikerült ellenőrizni (nincs internet?)."; pairing = false; return render(); }
    await KeyDB.set(k);
    key = k;
    pairing = false; justPaired = true; ss.set(null);
    shareKey(k);
    render();
    watch();
    refreshSyncBar();
  }
  // QR-kódból jött kód: bejelentkezés után magától párosít.
  function autoPair() {
    const code = ss.get();
    if (code && keyChecked && !key && !pairing && logged() && !iosHandoff()) pair(code);
  }
  async function unpair() {
    if (!(await Kerdes.ask("Törlöd a párosítást ezen a telefonon?", "A lista a laptopon megmarad, ide később újra párosíthatod."))) return;
    stop();
    await KeyDB.clear();
    key = null; justPaired = false;
    shareKey(null);
    localStorage.removeItem(CACHE);
    localStorage.removeItem(PENDING);
    render();
    refreshSyncBar();
  }

  // A párosító doboz (#par, a lap tetején) és a lap alja (#foot). Párosítás előtt: ha nincs
  // bejelentkezés, a bejelentkezés jön (app.js nyitja ki fent), ez a doboz üres; bejelentkezve a
  // kód megadása. Párosítás után eltűnik (közvetlenül utána egy kezdőképernyő-tipp marad).
  function renderPar() {
    const el = $("#par"), foot = $("#foot");
    if (foot) foot.innerHTML = key ? `<button data-shop-act="unpair">Párosítás törlése erről a telefonról</button>` : "";
    if (!el) return;
    if (!keyChecked) { el.innerHTML = ""; return; }
    if (key) {
      el.innerHTML = justPaired && !standalone() && !isIOS ? `
        <section class="parbox">
          <h2>Kész, párosítva</h2>
          <p>Utolsó lépés: tedd ki a Hidat a kezdőképernyőre, hogy appként nyíljon. A böngésző menüjében (☰ vagy ⋮): „Hozzáadás a kezdőképernyőhöz” (Samsung Internetben: „Oldal hozzáadása ehhez” → „Kezdőképernyő”).</p>
          <button data-par="ok">Rendben</button>
        </section>` : "";
      return;
    }
    if (iosHandoff()) {
      el.innerHTML = `
        <section class="parbox">
          <h2>iPhone: még két lépés</h2>
          <p>iPhone-on a kezdőképernyőre tett Híd külön fut a Safaritól, ezért a párosítás ott történik.</p>
          <ol>
            <li><button data-par="copy">Kód másolása</button> <span class="ok" id="parCopied"></span></li>
            <li>Lent a <b>Megosztás</b> gomb (négyzet felfelé nyíllal) → <b>„Főképernyőhöz adás”</b>.</li>
            <li>Nyisd meg a Hidat a főképernyőről, jelentkezz be, és a párosításnál koppints a <b>„Beillesztés”</b> gombra.</li>
          </ol>
          <button class="quiet" data-par="stay">Inkább itt, a Safariban használom</button>
        </section>`;
      return;
    }
    if (!logged()) { el.innerHTML = ""; return; }
    if (pairing) { el.innerHTML = `<section class="parbox"><h2>Párosítás…</h2></section>`; return; }
    el.innerHTML = `
      <section class="parbox">
        <h2>A telefon párosítása</h2>
        <p>A gépen: Kiértékelő → Utak → Vásárlási lista → „Telefon párosítása (QR-kód)”. Olvasd be a QR-kódot a telefon kamerájával, vagy add meg itt a kódot. Ezt egyszer kell.</p>
        <form class="pair" id="parForm">
          <input type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-…" aria-label="Párosító kód">
          <button type="button" class="quiet" data-par="paste">Beillesztés</button>
          <button type="submit">Párosítás</button>
          ${msg ? `<div class="err">${esc(msg)}</div>` : ""}
        </form>
      </section>`;
    $("#parForm").addEventListener("submit", (e) => { e.preventDefault(); pair(e.target.querySelector("input").value); });
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-par]");
    if (!b) return;
    const act = b.dataset.par;
    if (act === "ok") { justPaired = false; renderPar(); }
    else if (act === "stay") { iosStay = true; render(); refreshSyncBar(); autoPair(); }
    else if (act === "copy") {
      navigator.clipboard.writeText(ss.get() || "")
        .then(() => { const s = $("#parCopied"); if (s) s.textContent = "Másolva."; })
        .catch(() => { const s = $("#parCopied"); if (s) s.textContent = ss.get(); });
    } else if (act === "paste") {
      const inp = $("#parForm input");
      if (!navigator.clipboard || !navigator.clipboard.readText) { inp.focus(); return; }
      navigator.clipboard.readText().then((t) => { inp.value = t.trim(); if (inp.value) pair(inp.value); }).catch(() => inp.focus());
    }
  });

  function renderStatus() {
    const el = $("#shop-status");
    if (!el) return;
    const n = Object.keys(read(PENDING)).length;
    el.textContent = !logged() ? "Nincs bejelentkezés — a lista a legutóbbi állapotot mutatja."
      : !navigator.onLine ? "Offline — a változások a net visszatérésekor mennek fel."
      : n ? "Felküldésre vár…" : "Szinkronban a laptoppal.";
  }

  // A lista nem görget külön (a lap görgetését zavarta): alapból az első OPEN_LIMIT nyitott tétel
  // látszik, a többi és a megvett tételek egy-egy gombbal nyílnak.
  const OPEN_LIMIT = 8;
  let showAll = false, showBought = false;
  function render() {
    renderPar();
    const el = $("#vasarlas");
    if (!el) return;
    if (!keyChecked || !key) { el.innerHTML = ""; return; } // párosítás előtt nincs lista (a doboz fent van)
    // Ha épp gépelsz az új tétel mezőben, egy távoli frissítés ne vigye el a szöveget.
    const prevForm = $("#shopAdd");
    const keep = prevForm && { t: prevForm.t.value, p: prevForm.p.value, focus: document.activeElement && prevForm.contains(document.activeElement) ? document.activeElement.name : null };
    const items = list();
    const open = items.filter((w) => !w.done), bought = items.filter((w) => w.done);
    const sum = (arr) => arr.reduce((a, w) => a + (Number(w.price) || 0), 0);
    const left = sum(open), boughtSum = sum(bought), all = left + boughtSum;
    const row = (w) => `
      <div class="item${w.done ? " done" : ""}" data-shop="${w.id}">
        <button class="check" data-shop-act="toggle" aria-label="Megvettem" aria-pressed="${!!w.done}"><span class="box">${CHECK}</span></button>
        <span class="stxt">${esc(w.text)}</span>
        ${w.price != null && w.price !== "" ? `<span class="sprice">${kFmt(Number(w.price) || 0)}</span>` : ""}
        <button class="del" data-shop-act="del" aria-label="Törlés">${CROSS}</button>
      </div>`;
    el.innerHTML = `
      <section class="block shop">
        <div class="bhead"><h2>Vásárlási lista</h2><span class="count">${open.length} hátra</span></div>
        <div class="shop-list">${open.length ? (showAll ? open : open.slice(0, OPEN_LIMIT)).map(row).join("") : `<div class="empty">${bought.length ? "Minden megvan." : "Üres a lista."}</div>`}${showBought ? bought.map(row).join("") : ""}</div>
        ${open.length > OPEN_LIMIT || bought.length ? `<div class="doneBar">
          ${open.length > OPEN_LIMIT ? `<button data-shop-act="more">${showAll ? "Kevesebb" : `További ${open.length - OPEN_LIMIT} tétel`}</button>` : "<span></span>"}
          ${bought.length ? `<button data-shop-act="bought">${showBought ? "Megvett tételek elrejtése" : `Megvett tételek (${bought.length})`}</button>` : ""}</div>` : ""}
        ${all ? `<div class="shop-total"><div><span>Még hátra: <b>${kFmt(left)}</b></span><span>megvéve ${kFmt(boughtSum)} / ${kFmt(all)}</span></div><div class="bar"><i style="width:${(boughtSum / all) * 100}%"></i></div></div>` : ""}
        <form class="add" id="shopAdd">
          <input type="text" name="t" enterkeyhint="done" autocomplete="off" placeholder="Új tétel…" aria-label="Új tétel: Vásárlási lista">
          <input type="number" name="p" inputmode="decimal" min="0" step="any" placeholder="k" aria-label="Összeg (ezer Ft)" class="kprice">
          <button type="submit" aria-label="Hozzáadás: Vásárlási lista">${PLUS}</button>
        </form>
        <div class="shop-foot"><span id="shop-status"></span></div>
      </section>`;
    if (keep) {
      const f = $("#shopAdd");
      f.t.value = keep.t; f.p.value = keep.p;
      if (keep.focus) f[keep.focus].focus();
    }
    $("#shopAdd").addEventListener("submit", (e) => {
      e.preventDefault();
      const f = e.target, text = f.t.value.trim(), price = f.p.value;
      if (!text) return;
      f.t.value = ""; f.p.value = "";
      const max = Math.max(-1, ...open.map((w) => w.order ?? 0));
      change(newId(), { text, price: price === "" ? null : Math.max(0, Number(price)), done: false, doneAt: null, order: max + 1, deleted: false });
      const t = $("#shopAdd input[name=t]"); if (t) t.focus();
    });
    renderStatus();
  }

  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-shop-act]");
    if (!b) return;
    const act = b.dataset.shopAct, row = b.closest("[data-shop]"), id = row && row.dataset.shop;
    const w = id && read(CACHE)[id];
    if (act === "toggle" && w) change(id, { done: !w.done, doneAt: w.done ? null : Date.now() });
    else if (act === "del" && w) Kerdes.ask("Törlöd ezt a tételt?", `„${w.text}”`).then((ok) => { if (ok && read(CACHE)[id]) change(id, { deleted: true }); });
    else if (act === "unpair") unpair();
    else if (act === "more") { showAll = !showAll; render(); }
    else if (act === "bought") { showBought = !showBought; render(); }
  });
  window.addEventListener("online", () => { flush(); watch(); });
  // A lenyitott rész csak addig marad nyitva, amíg az app előtérben van (mint az „Egész hét”).
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { if (showAll || showBought) { showAll = showBought = false; render(); } }
    else { flush(); watch(); }
  });

  KeyDB.get().then((k) => { key = k; keyChecked = true; shareKey(k); render(); refreshSyncBar(); if (key) { watch(); flush(); } else autoPair(); });

  // app.js hívja be- és kijelentkezéskor.
  function onAuth(state) {
    if (state && state.loggedIn) { watch(); flush(); } else stop();
    if (typeof HetiTerv !== "undefined") HetiTerv.onAuth(state);
    if (typeof Napi !== "undefined") Napi.onAuth(state);
    if (!(state && state.loggedIn)) msg = "";
    render();
    autoPair();
  }
  // app.js kérdezi: nyíljon-e ki magától a bejelentkezés (párosítatlan telefon, és nem az iPhone-os átadás).
  const wantsLogin = () => keyChecked && !key && !iosHandoff();
  const hasPending = () => !!ss.get();
  return { onAuth, flush, wantsLogin, hasPending };
})();

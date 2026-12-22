// A blokkok (ágak) nevei fiókonként a Kiértékelőből jönnek (hetiterv.js, sched/config, a
// lista-kulccsal). Párosítás előtt, és amíg az első nevek meg nem jönnek, nincs blokk: a
// helyben tárolt tételek ilyenkor is megmaradnak, csak nem látszanak. Megszüntetett blokk
// (hidden) nem látszik, a tételei megmaradnak.
const COLORS = ["green", "gold", "blue", "purple", "red", "indigo", "teal", "olive"];
let SECTIONS = [];
const readSections = () => {
  const c = typeof HetiTerv !== "undefined" ? HetiTerv.config() : null;
  return c ? c.blocks.filter((b) => !b.hidden).map((b) => ({ k: b.id, name: b.label, cls: "c-" + (COLORS.includes(b.color) ? b.color : "green") })) : [];
};
const CHECK = '<svg viewBox="0 0 24 24"><path d="M5 13l4 4L19 7"/></svg>';
const CROSS = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const PLUS = '<svg viewBox="0 0 24 24" style="width:20px;height:20px"><path d="M12 5v14M5 12h14"/></svg>';
const GRIP = '<svg viewBox="0 0 24 24"><path d="M7 8h10M7 12h10M7 16h10"/></svg>';
// Hajtás: a „Kilátásban” jelölés (nem aktuális, valamire vár, de szem előtt marad).
const SPROUT = '<svg viewBox="0 0 24 24" class="sprout"><path d="M2 9a10 10 0 1 0 20 0M12 19a10 10 0 0 1 10-10M2 9a10 10 0 0 1 10 10M12 4a9.7 9.7 0 0 1 2.99 7.5M9.01 11.5A9.7 9.7 0 0 1 12 4"/></svg>';

let items = [];            // minden rekord, a törölt is (jelölővel)
const showDone = {};
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const setStatus = (t) => { $("#status").textContent = t; };
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const live = (k) => items.filter((i) => i.block === k && !i.deleted);
// Sorrend: kisebb "order" van feljebb. A régi, order nélküli tételeknél -updatedAt, így a
// megszokott "legújabb felül" sorrend marad, amíg át nem rendezed őket.
const orderKey = (i) => (i.order ?? -i.updatedAt);

function shell() {
  SECTIONS = readSections();
  const paired = typeof HetiTerv !== "undefined" && HetiTerv.paired();
  $("#blocks").innerHTML = SECTIONS.length ? SECTIONS.map((s) => `
    <section class="block ${s.cls}" id="blk-${esc(s.k)}">
      <div class="bhead"><h2>${esc(s.name)}</h2><span class="count" id="cnt-${esc(s.k)}"></span></div>
      <div class="list" id="list-${esc(s.k)}"></div>
      <div class="doneBar" id="done-${esc(s.k)}"></div>
      <form class="add" data-k="${esc(s.k)}">
        <input type="text" enterkeyhint="done" autocomplete="off" placeholder="Új tétel…" aria-label="Új tétel: ${esc(s.name)}">
        <button type="submit" aria-label="Hozzáadás: ${esc(s.name)}">${PLUS}</button>
      </form>
    </section>`).join("")
    : `<div class="noblocks">${paired
      ? "A blokkjaid nevei a Kiértékelőből érkeznek. Nyisd meg egyszer a Kiértékelőt a gépen, és itt megjelennek."
      : "A blokkjaid a párosítás után jelennek meg (fent)."}</div>`;
  document.querySelectorAll(".add").forEach((f) => f.addEventListener("submit", (e) => {
    e.preventDefault();
    const inp = $("input", f), text = inp.value.trim();
    if (!text) return;
    const now = Date.now();
    save({ id: newId(), block: f.dataset.k, text, done: false, deleted: false, order: -now, updatedAt: now });
    inp.value = "";
    inp.focus();
  }));
}

function renderBlock(k) {
  if (!$("#list-" + k)) return; // nem látszó (megszüntetett vagy még nem ismert) blokk
  const list = live(k);
  const byOrder = (a, b) => orderKey(a) - orderKey(b);
  const open = list.filter((i) => !i.done && !i.later).sort(byOrder);
  const later = list.filter((i) => !i.done && i.later).sort(byOrder); // „Kilátásban”: mindig a blokk alján, halványan
  const done = list.filter((i) => i.done).sort((a, b) => b.updatedAt - a.updatedAt);
  $("#cnt-" + k).textContent = open.length + " nyitott" + (later.length ? " · " + later.length + " kilátásban" : "");
  const row = (i) => {
    const lt = !i.done && i.later;
    return `
    <div class="item${i.done ? " done" : ""}${lt ? " later" : ""}" data-id="${i.id}">
      ${i.done || lt ? '<span class="grip" aria-hidden="true"></span>' : `<button class="grip" aria-label="Áthelyezés (húzd, vagy fel/le nyíl)">${GRIP}</button>`}
      <button class="check" data-act="toggle" aria-label="Kész" aria-pressed="${i.done}"><span class="box">${CHECK}</span></button>
      ${lt ? `<div class="tcol">
        <input class="txt" type="text" value="${esc(i.text)}" aria-label="Tétel szövege">
        <input class="note" type="text" value="${esc(i.note || "")}" placeholder="megjegyzés…" enterkeyhint="done" autocomplete="off" aria-label="Megjegyzés: mire vár">
      </div>` : `<input class="txt" type="text" value="${esc(i.text)}" aria-label="Tétel szövege">`}
      ${i.done ? "" : `<button class="lat" data-act="later" aria-label="${lt ? "Vissza a nyitott tételek közé" : "Kilátásban (nem aktuális, de szem előtt marad)"}" aria-pressed="${lt}">${SPROUT}</button>`}
      <button class="del" data-act="del" aria-label="Törlés">${CROSS}</button>
    </div>`;
  };
  $("#list-" + k).innerHTML = (open.length ? open.map(row).join("") : '<div class="empty">Nincs nyitott tétel.</div>') + later.map(row).join("") + (showDone[k] ? done.map(row).join("") : "");
  $("#done-" + k).innerHTML = done.length
    ? `<button data-act="showdone">${showDone[k] ? "Kész tételek elrejtése" : "Kész tételek (" + done.length + ")"}</button>` + (showDone[k] ? '<button class="clear" data-act="clear">Kész tételek törlése</button>' : "")
    : "";
}
const renderAll = () => SECTIONS.forEach((s) => renderBlock(s.k));
// hetiterv.js hívja, ha új nevek jöttek (vagy párosítás változott): csak akkor rajzol újra, ha
// tényleg változott valami, hogy a félig beírt új tétel ne vesszen el.
let sectionsSig = null;
function onConfig() {
  const sig = JSON.stringify([readSections(), typeof HetiTerv !== "undefined" && HetiTerv.paired()]);
  if (sig !== sectionsSig) { sectionsSig = sig; shell(); renderAll(); }
  if (typeof Napi !== "undefined") { Napi.render(); Napi.heti(); }
}

// Módosítás: memória + IndexedDB + (ha lehet) felhő. A syncPush hívás a szinkron csatlakozási helye.
function save(item) {
  const i = items.findIndex((x) => x.id === item.id);
  if (i >= 0) items[i] = item; else items.push(item);
  renderBlock(item.block);
  setStatus("Mentés…");
  Store.put(item).then(() => { setStatus("Mentve a telefonon"); syncPush(item); }).catch(() => setStatus("A mentés nem sikerült — próbáld újra."));
}

const hasSync = () => typeof Sync !== "undefined";
function syncPush(item) { try { if (hasSync()) Sync.push(item); } catch (e) {} }
function syncFlush() { try { if (hasSync()) Sync.syncAll(items.slice()); } catch (e) {} }

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const blk = b.closest(".block"); if (!blk) return;
  const k = blk.id.slice(4), act = b.dataset.act, row = b.closest(".item");
  const it = row && items.find((x) => x.id === row.dataset.id);
  // doneAt: mikor lett kész (a későbbi elemzéshez; az updatedAt egy későbbi módosítással felülíródhat).
  if (act === "toggle" && it) {
    const now = Date.now();
    // Kipipáláskor egy rövid rezgés (ahol a telefon engedi; iPhone-on a böngésző nem támogatja).
    if (!it.done && navigator.vibrate) { try { navigator.vibrate(15); } catch (_) {} }
    save({ ...it, done: !it.done, doneAt: it.done ? null : now, updatedAt: now });
  }
  else if (act === "later" && it) {
    // Visszaváltáskor a rendes nyitott tételek végére kerül, vagyis szinte ugyanott marad, ahol volt.
    const upd = { ...it, later: !it.later, updatedAt: Date.now() };
    if (it.later) upd.order = Math.max(orderKey(it), ...live(k).filter((i) => !i.done && !i.later).map((i) => orderKey(i) + 1));
    save(upd);
  }
  else if (act === "del" && it) {
    Kerdes.ask("Törlöd ezt a tételt?", `„${it.text}”`).then((ok) => {
      const cur = ok && items.find((x) => x.id === it.id); // a válasz alatt szinkronnal változhatott
      if (cur && !cur.deleted) save({ ...cur, deleted: true, updatedAt: Date.now() });
    });
  }
  else if (act === "showdone") { showDone[k] = !showDone[k]; renderBlock(k); }
  else if (act === "clear") Kerdes.ask("Törlöd a kész tételeket ebből a blokkból?").then((ok) => {
    if (!ok) return;
    const now = Date.now();
    const changed = live(k).filter((i) => i.done).map((i) => ({ ...i, deleted: true, updatedAt: now }));
    changed.forEach((c) => { items[items.findIndex((x) => x.id === c.id)] = c; });
    renderBlock(k);
    Store.putMany(changed).then(() => { setStatus("Mentve a telefonon"); changed.forEach(syncPush); }).catch(() => setStatus("A mentés nem sikerült — próbáld újra."));
  });
});

let editTimer = null;
document.addEventListener("input", (e) => {
  const field = e.target.classList.contains("txt") ? "text" : e.target.classList.contains("note") ? "note" : null;
  if (!field) return;
  const row = e.target.closest(".item");
  const it = items.find((x) => x.id === row.dataset.id);
  if (!it) return;
  const updated = { ...it, [field]: e.target.value, updatedAt: Date.now() };
  items[items.findIndex((x) => x.id === it.id)] = updated;
  setStatus("Mentés…");
  clearTimeout(editTimer);
  editTimer = setTimeout(() => Store.put(updated).then(() => { setStatus("Mentve a telefonon"); syncPush(updated); }).catch(() => setStatus("A mentés nem sikerült — próbáld újra.")), 400);
});

// --- Átrendezés: a fogantyút húzva (ujj, egér), vagy a fogantyún fel/le nyíllal ---
// Húzáskor a tétel az ujjat követi, a többi finoman félrecsúszik, elengedéskor a tétel a
// helyére siklik. Csak az áthelyezett tétel kap új "order" értéket (a két új szomszédja
// közé), így egyetlen mentés és egyetlen (titkosított) felküldés történik — a Kiértékelő
// Jegyzet füle ebből élőben frissül.
const SETTLE_MS = 180;
const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// ids: a nyitott tételek új sorrendje; id: az áthelyezett tétel.
function commitOrder(k, ids, id) {
  const it = items.find((x) => x.id === id);
  if (!it) return;
  const idx = ids.indexOf(id);
  const key = (x) => orderKey(items.find((i) => i.id === x));
  const prev = ids[idx - 1], next = ids[idx + 1], cur = orderKey(it);
  if ((!prev || key(prev) < cur) && (!next || cur < key(next))) { renderBlock(k); return; } // nem mozdult
  const order = prev && next ? (key(prev) + key(next)) / 2 : prev ? key(prev) + 1 : key(next) - 1;
  save({ ...it, order, updatedAt: Date.now() });
}

let drag = null;
document.addEventListener("pointerdown", (e) => {
  const h = e.target.closest("button.grip");
  if (!h || drag) return;
  e.preventDefault();
  try { h.setPointerCapture(e.pointerId); } catch (err) {}
  const row = h.closest(".item");
  const rows = [...row.parentElement.querySelectorAll(".item:not(.done):not(.later)")];
  const rects = rows.map((r) => r.getBoundingClientRect());
  const from = rows.indexOf(row);
  const gap = rows.length > 1 ? rects[1].top - rects[0].bottom : 0;
  drag = { row, rows, rects, from, to: from, step: rects[from].height + gap, startY: e.clientY, dy: 0, k: row.closest(".block").id.slice(4) };
  row.classList.add("dragging");
  rows.forEach((r) => { if (r !== row) r.classList.add("shifting"); });
  document.body.classList.add("is-dragging");
});
document.addEventListener("pointermove", (e) => {
  if (!drag || drag.settling) return;
  const { row, rows, rects, from, step } = drag;
  // A tétel nem húzható ki a nyitott tételek listájából.
  const min = rects[0].top - rects[from].top, max = rects[rects.length - 1].bottom - rects[from].bottom;
  const dy = Math.max(min, Math.min(max, e.clientY - drag.startY));
  drag.dy = dy;
  row.style.transform = `translateY(${dy}px)`;
  const center = rects[from].top + rects[from].height / 2 + dy;
  let to = from;
  rects.forEach((r, i) => {
    const mid = r.top + r.height / 2;
    if (i < from && center <= mid + 2) to = Math.min(to, i); // +2 px tűrés: a sorok magassága pár tized pixelben eltérhet
    if (i > from && center >= mid - 2) to = Math.max(to, i);
  });
  drag.to = to;
  rows.forEach((r, i) => {
    if (i === from) return;
    const shift = from < i && i <= to ? -step : to <= i && i < from ? step : 0;
    r.style.transform = shift ? `translateY(${shift}px)` : "";
  });
});
function endDrag() {
  if (!drag || drag.settling) return;
  const d = drag;
  d.settling = true;
  const { row, rows, rects, from, to, k } = d;
  const offset = to > from ? rects[to].bottom - rects[from].bottom : to < from ? rects[to].top - rects[from].top : 0;
  row.classList.add("settling");
  row.style.transform = offset ? `translateY(${offset}px)` : "";
  const finish = () => {
    drag = null;
    document.body.classList.remove("is-dragging");
    if (to === from) {
      rows.forEach((r) => { r.classList.remove("dragging", "shifting", "settling"); r.style.transform = ""; });
      if (Math.abs(d.dy) < 3) row.querySelector("button.grip").focus(); // csak koppintás volt: jöhetnek a nyilak
      return;
    }
    const ids = rows.map((r) => r.dataset.id);
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    commitOrder(k, ids, row.dataset.id); // újrarajzol: a tételek már a végleges helyükön vannak
  };
  if (reduceMotion()) finish(); else setTimeout(finish, SETTLE_MS);
}
document.addEventListener("pointerup", endDrag);
document.addEventListener("pointercancel", endDrag);

// Billentyű: a két tétel helyet cserél, rövid csúszó animációval.
document.addEventListener("keydown", (e) => {
  const h = e.target.closest && e.target.closest("button.grip");
  if (!h || drag || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
  e.preventDefault();
  const row = h.closest(".item"), k = row.closest(".block").id.slice(4);
  const rows = [...row.parentElement.querySelectorAll(".item:not(.done):not(.later)")];
  const from = rows.indexOf(row), to = from + (e.key === "ArrowUp" ? -1 : 1);
  if (to < 0 || to >= rows.length) return;
  const before = new Map(rows.map((r) => [r.dataset.id, r.getBoundingClientRect().top]));
  const ids = rows.map((r) => r.dataset.id);
  ids.splice(to, 0, ids.splice(from, 1)[0]);
  const id = row.dataset.id;
  commitOrder(k, ids, id);
  const g = $(`#list-${k} .item[data-id="${id}"] button.grip`);
  if (g) g.focus();
  if (reduceMotion()) return;
  document.querySelectorAll(`#list-${k} .item:not(.done):not(.later)`).forEach((r) => {
    const dy = before.get(r.dataset.id) - r.getBoundingClientRect().top;
    if (!dy) return;
    r.style.transform = `translateY(${dy}px)`;
    r.getBoundingClientRect(); // a kiinduló helyzet rögzítése, hogy az átmenet elinduljon
    r.classList.add("settling");
    r.style.transform = "";
    setTimeout(() => r.classList.remove("settling"), SETTLE_MS);
  });
});

// --- Automatikus heti tételek ---
// A megadott nap és óra után, amikor először nyitod meg az appot, a tétel bekerül a blokk
// tetejére. Hetente egyszer (helyi jelölő + egyedi azonosító), és csak WINDOW_DAYS napig
// pótolja: ha egész hétvégén nem nyitod meg, a régi már nem jön elő. Ha az előző heti még
// nyitott, nem tesz mellé újat. dow: 0 = vasárnap … 6 = szombat.
// A lista fiókonként a Kiértékelőben állítható (Heti → Heti terv beállítása), és a heti tervvel
// jön át (hetiterv.js, a lista-kulccsal); párosítás nélkül nincs automatikus tétel.
const AUTO_SEEN = "hid-auto-tetelek", WINDOW_DAYS = 3;
const ymdLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
let itemsLoaded = false;
function autoItems() {
  if (!itemsLoaded) return;
  let seen = {};
  try { seen = JSON.parse(localStorage.getItem(AUTO_SEEN)) || {}; } catch (e) {}
  const now = new Date();
  const AUTO = typeof HetiTerv !== "undefined" ? HetiTerv.auto().filter((a) => readSections().some((s) => s.k === a.block)) : [];
  AUTO.forEach((a) => {
    let at;
    if (a.date) { // egyszeri tétel (pl. negyedéves felülvizsgálat): csak a megadott napon
      at = new Date(a.date + "T00:00:00"); at.setHours(a.hour);
      if (at > now) return;
    } else {
      at = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() - a.dow + 7) % 7), a.hour);
      if (at > now) at.setDate(at.getDate() - 7); // a legutóbbi, már elmúlt időpont
    }
    const occ = ymdLocal(at), id = `auto-${a.key}-${occ}`;
    if (seen[a.key] >= occ) return;
    seen[a.key] = occ;
    if (now - at > WINDOW_DAYS * 86400000) return;
    if (items.some((i) => i.id === id || (i.auto === a.key && !i.done && !i.deleted))) return;
    const t = Date.now();
    save({ id, block: a.block, text: a.text, auto: a.key, done: false, deleted: false, order: -t, updatedAt: t });
  });
  try { localStorage.setItem(AUTO_SEEN, JSON.stringify(seen)); } catch (e) {}
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) autoItems(); });

onConfig();
Store.all().then((all) => { items = all.map((i) => (i.order == null ? { ...i, order: -i.updatedAt } : i)); itemsLoaded = true; autoItems(); renderAll(); syncFlush(); }).catch(() => setStatus("A helyi tár nem érhető el — a tételek nem maradnak meg."));
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

// --- Szinkron: kicsi bejelentkezési sáv a fejléc alatt ---
let syncLoginOpen = false, lastSyncState = null;
// vasarlas.js hívja, ha a párosítás állapota változott (a bejelentkezés ki- vagy becsukódik).
function refreshSync() { if (lastSyncState) renderSync(lastSyncState); }
function renderSync(state) {
  const el = $("#sync");
  if (!hasSync()) { el.innerHTML = ""; return; }
  lastSyncState = state;
  // Másik fiók lépett be ezen a telefonon: a szinkron szünetel, a helyi adatok rejtve.
  document.body.classList.toggle("foreign", !!(state && state.foreign));
  if (state && state.foreign) {
    el.innerHTML = `
      <div class="foreign-box">
        <p>Bejelentkezve: <b>${esc(state.email)}</b>. Ezen a telefonon egy másik fiók adatai vannak, ezért a szinkron szünetel.</p>
        <p id="foreignInfo"></p>
        <div><button data-sync="wipe" class="wipe">A másik fiók adatainak törlése erről a telefonról</button> <button data-sync="out">Kijelentkezés</button></div>
      </div>`;
    Sync.foreignPending().then((n) => {
      const i = $("#foreignInfo");
      if (i) i.textContent = n
        ? `${n} változás még nem ment fel a másik fiókba, törléskor ezek elvesznek. Ha ez gond, előbb jelentkezz ki, és lépj be a másik fiókkal, hogy felmenjenek.`
        : "Ami itt van, az már fent van a másik fiókban, onnan a törlés után sem tűnik el.";
    });
    return;
  }
  if (state && state.loggedIn) {
    syncLoginOpen = false;
    el.innerHTML = `Bejelentkezve: ${esc(state.email)} · <button data-sync="out">Kijelentkezés</button>`;
    return;
  }
  // Párosítatlan telefonon a bejelentkezés magától nyitva van: előbb ez, utána a párosítás.
  const setup = typeof Vasarlas !== "undefined" && Vasarlas.wantsLogin();
  if (!syncLoginOpen && !setup) {
    el.innerHTML = `Csak ezen a telefonon tárolva · <a href="#" class="link" data-sync="open">Bejelentkezés a szinkronhoz</a>`;
    return;
  }
  el.innerHTML = `
    ${setup ? `<div class="setup-h"><b>Bejelentkezés</b>Az e-mail címed és az <strong>alap (belépési) jelszavad</strong> kell: az, amit a fiókodhoz a Firebase e-mailjében állítottál be. Nem a titkosítási jelszó, azt a telefonon soha ne írd be. ${Vasarlas.hasPending() ? "Utána a párosítás magától megtörténik." : "Utána jön a párosítás."}</div>` : ""}
    <form id="syncForm"${setup ? ' class="big"' : ""}>
      <input type="email" name="email" placeholder="E-mail" autocomplete="username" required>
      <input type="password" name="password" placeholder="Alap (belépési) jelszó" autocomplete="current-password" required>
      <button type="submit">Belépés</button>
    </form>`;
  $("#syncForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await Sync.login(f.get("email").trim(), f.get("password"));
      syncFlush();
    } catch (err) {
      const known = {
        "auth/invalid-credential": "Hibás e-mail vagy jelszó.",
        "auth/invalid-email": "Érvénytelen e-mail cím.",
        "auth/user-disabled": "Ez a fiók le van tiltva.",
        "auth/too-many-requests": "Túl sok próbálkozás — várj egy kicsit, és próbáld újra.",
        "auth/network-request-failed": "Nincs internetkapcsolat.",
      };
      $("#sync").insertAdjacentHTML("beforeend", `<div class="err">${esc(known[err.code] || "A bejelentkezés nem sikerült.")}</div>`);
    }
  });
}
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-sync]");
  if (!t) return;
  e.preventDefault();
  if (t.dataset.sync === "open") { syncLoginOpen = true; renderSync({ loggedIn: false }); }
  else if (t.dataset.sync === "out") { Sync.logout(); }
  else if (t.dataset.sync === "wipe") Kerdes.ask("Törlöd a másik fiók adatait erről a telefonról?", "A felhőben lévő adataihoz ez nem nyúl.").then((ok) => { if (ok) Sync.wipeLocal(); });
});
window.addEventListener("online", syncFlush);
try {
  if (hasSync()) {
    // Bejelentkezett állapotban (az app indulásakor is) felküldjük, ami még nincs fent.
    Sync.init((state) => {
      renderSync(state);
      if (state && state.loggedIn) syncFlush();
      if (typeof Napi !== "undefined") { Napi.render(); if (state && state.loggedIn) Napi.flush(); }
      if (typeof Vasarlas !== "undefined") Vasarlas.onAuth(state);
    });
    renderSync({ loggedIn: Sync.isLoggedIn(), email: Sync.email() });
  }
} catch (e) {}

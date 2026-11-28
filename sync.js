// Szinkron a Firebasehez. Az app offline is teljesen működik: ez a réteg csak
// akkor próbál a felhővel beszélni, ha van bejelentkezés és internet.
//
// A telefon SOHA nem kapja meg a privát kulcsot — csak a nyilvános kulcsot,
// amit a Firestore-ból tölt le (users/{uid}/meta/keys). Ezért egy tételt csak
// titkosítva tud felküldeni, visszafejteni soha nem tud. A kulcsot egy külön
// laptopos eszköz (kulcs-beallitas.html, később a Kiértékelő) hozza létre.
//
// Firestore-adatszerkezet:
//   users/{uid}/meta/keys        -> { publicKey, keyfile, createdAt }
//   users/{uid}/items/{itemId}   -> { updatedAt, blob }   (blob = HidCrypto.encryptItem eredménye)
//   users/{uid}/days/{nap}       -> { updatedAt, blob }   (a napi „Ma” kártya, napi.js)
//
// Több felhasználó (2026-11-28): a telefon helyi adata egy fiókhoz tartozik (OWNER_KEY, az első
// bejelentkezéskor rögzül). Ha másik fiók lép be, a szinkron szünetel (isLoggedIn hamis), semmi
// nem megy fel az új fiókba, és az app felajánlja a helyi adatok törlését erről a telefonról.
const Sync = (() => {
  const PENDING_KEY = "hid-sync-pending";
  const PUBKEY_KEY = "hid-sync-pubkey";
  const SYNCED_KEY = "hid-sync-synced"; // { id: updatedAt } — mi van már fent a felhőben, milyen állapotban
  const OWNER_KEY = "hid-owner";        // melyik fiókhoz tartozik a telefonon tárolt adat
  // A telefon minden helyi adata (a törléshez, ha másik fiók veszi át a telefont).
  const LOCAL_KEYS = [PENDING_KEY, PUBKEY_KEY, SYNCED_KEY, "hid-napi", "hid-napi-pending", "hid-napi-heti-rejtve",
    "hid-vasarlas-cache", "hid-vasarlas-pending", "hid-hetiterv-cache", "hid-auto-tetelek"];
  let app = null, auth = null, db = null;
  let user = null, foreign = false, publicKey = null;
  const active = () => !!user && !foreign; // bejelentkezve, és a helyi adat is ezé a fióké
  let onStatus = () => {};

  function ensureFirebase() {
    if (app) return true;
    if (typeof firebase === "undefined" || !window.FIREBASE_CONFIG) return false;
    app = firebase.initializeApp(window.FIREBASE_CONFIG);
    auth = firebase.auth();
    db = firebase.firestore();
    auth.onAuthStateChanged((u) => {
      user = u;
      publicKey = null; foreign = false;
      if (!u) { localStorage.removeItem(PUBKEY_KEY); return onStatus({ loggedIn: false }); }
      const owner = localStorage.getItem(OWNER_KEY);
      if (!owner) localStorage.setItem(OWNER_KEY, u.uid); // első bejelentkezés: a helyi adat ezé a fióké
      else if (owner !== u.uid) foreign = true;
      onStatus(foreign ? { loggedIn: false, foreign: true, email: u.email } : { loggedIn: true, email: u.email });
    });
    // A telefon a háttérben (lezárt képernyő, másik app) elveszítheti az élő kapcsolatot, és
    // visszatéréskor csak sokára, vagy újratöltésig nem kapja meg a gépen beírtakat. Ezért
    // visszatéréskor a kapcsolatot újraindítjuk: minden élő figyelés (napi kártya, vásárlás,
    // heti terv) azonnal friss adatot kér.
    let hiddenAt = 0;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (!hiddenAt || Date.now() - hiddenAt < 3000) return;
      hiddenAt = 0;
      db.disableNetwork().then(() => db.enableNetwork()).catch(() => {});
    });
    window.addEventListener("online", () => { db.enableNetwork().catch(() => {}); });
    return true;
  }

  function pending() { try { return JSON.parse(localStorage.getItem(PENDING_KEY) || "[]"); } catch { return []; } }
  function setPending(ids) { localStorage.setItem(PENDING_KEY, JSON.stringify(Array.from(new Set(ids)))); }
  function markPending(id) { setPending(pending().concat([id])); }
  function clearPendingOne(id) { setPending(pending().filter((x) => x !== id)); }
  function synced() { try { return JSON.parse(localStorage.getItem(SYNCED_KEY) || "{}"); } catch { return {}; } }
  function markSynced(item) { const s = synced(); s[item.id] = item.updatedAt; localStorage.setItem(SYNCED_KEY, JSON.stringify(s)); }

  async function loadPublicKey() {
    if (publicKey) return publicKey;
    const cached = localStorage.getItem(PUBKEY_KEY);
    if (cached) { publicKey = await HidCrypto.importPublicKey(cached); return publicKey; }
    if (!active()) return null;
    const snap = await db.collection("users").doc(user.uid).collection("meta").doc("keys").get();
    if (!snap.exists || !snap.data().publicKey) return null;
    const spki = snap.data().publicKey;
    localStorage.setItem(PUBKEY_KEY, spki);
    publicKey = await HidCrypto.importPublicKey(spki);
    return publicKey;
  }

  async function pushOne(item) {
    if (!active()) { markPending(item.id); return false; }
    const pub = await loadPublicKey().catch(() => null);
    if (!pub) { markPending(item.id); return false; }
    try {
      const blob = await HidCrypto.encryptItem(pub, { block: item.block, text: item.text, done: item.done, doneAt: item.doneAt ?? null, deleted: item.deleted, order: item.order, later: !!item.later, note: item.note || "" });
      await db.collection("users").doc(user.uid).collection("items").doc(item.id).set({ updatedAt: item.updatedAt, blob });
      clearPendingOne(item.id);
      markSynced(item);
      return true;
    } catch (e) { markPending(item.id); return false; }
  }

  return {
    // statusCb({loggedIn, email}) — hívódik be- és kijelentkezéskor.
    init(statusCb) {
      if (statusCb) onStatus = statusCb;
      try { ensureFirebase(); } catch (e) { /* offline vagy a fájlok még nincsenek betöltve */ }
    },
    ready: () => !!(app && auth),
    isLoggedIn: active,
    uid: () => (active() ? user.uid : null),
    db: () => db, // a vásárlási listának (vasarlas.js), ami saját kulccsal olvas és ír
    email: () => (user ? user.email : null),
    async login(email, password) {
      if (!ensureFirebase()) throw new Error("A szinkron most nem érhető el (nincs internet?).");
      await auth.signInWithEmailAndPassword(email, password);
    },
    async logout() { if (auth) await auth.signOut(); },
    // Egy tétel felküldése. Ha nincs net/bejelentkezés/kulcs, csak megjegyzi, hogy még várakozik.
    push(item) {
      if (!navigator.onLine) { markPending(item.id); return; }
      pushOne(item);
    },
    // Minden olyan tétel felküldése, ami még nincs fent, vagy azóta változott. Ez pótolja
    // a szinkron bevezetése előtt felvett tételeket is. Induláskor, bejelentkezéskor és
    // online-ra váltáskor hívjuk; ami már fent van, azt nem küldi újra.
    async syncAll(all) {
      if (!navigator.onLine || !active()) return;
      const s = synced();
      for (const item of all) {
        if (s[item.id] !== item.updatedAt) await pushOne(item);
      }
    },
    // Egy tetszőleges objektum titkosított felküldése (pl. days/{nap}). Igazat ad, ha sikerült;
    // ha nincs net, bejelentkezés vagy kulcs, hamisat — a hívó később újrapróbálja.
    async putEncrypted(col, id, obj, updatedAt) {
      if (!navigator.onLine || !active()) return false;
      const pub = await loadPublicKey().catch(() => null);
      if (!pub) return false;
      try {
        const blob = await HidCrypto.encryptItem(pub, obj);
        await db.collection("users").doc(user.uid).collection(col).doc(id).set({ updatedAt, blob });
        return true;
      } catch (e) { return false; }
    },
    // Másik fiók adatai a telefonon: hány változás nem ment még fel az előző fiókba (törléskor elveszne).
    async foreignPending() {
      const s = synced();
      let n = 0;
      try { n += (await Store.all()).filter((i) => s[i.id] !== i.updatedAt).length; } catch (e) {}
      const arr = (k) => { try { return JSON.parse(localStorage.getItem(k)) || []; } catch (e) { return []; } };
      const obj = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch (e) { return {}; } };
      return n + arr("hid-napi-pending").length + Object.keys(obj("hid-vasarlas-pending")).length;
    },
    // A telefon helyi adatainak törlése, és átadás a most bejelentkezett fióknak. A felhőben lévő
    // adatokhoz nem nyúl. Utána újratölt, hogy minden rész tisztán induljon.
    async wipeLocal() {
      if (!user) return;
      LOCAL_KEYS.forEach((k) => localStorage.removeItem(k));
      const clearIdb = (name, store) => new Promise((res) => {
        const r = indexedDB.open(name, 1);
        r.onupgradeneeded = () => r.result.createObjectStore(store, name === "hid-lista" ? { keyPath: "id" } : undefined);
        r.onsuccess = () => { try { const t = r.result.transaction(store, "readwrite"); t.objectStore(store).clear(); t.oncomplete = t.onerror = () => { r.result.close(); res(); }; } catch (e) { res(); } };
        r.onerror = () => res();
      });
      await clearIdb("hid-lista", "items");
      await clearIdb("hid-vasarlas", "k");
      localStorage.setItem(OWNER_KEY, user.uid);
      location.reload();
    },
  };
})();

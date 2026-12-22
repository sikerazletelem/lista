// Offline-first: az app fájljait az első betöltéskor a telefon tárolja.
// Verziót emelve (CACHE) a régi fájlok lecserélődnek.
// v2: bekerült a szinkron (sync.js, hid-crypto.js, firebase-config.js). A nagy,
// online-hoz szükséges Firebase-fájlokat (vendor/) szándékosan nem előtöltjük itt —
// azok az első sikeres online látogatáskor kerülnek gyorsítótárba a lenti fetch-kezelővel,
// hogy egy hibás letöltés ne akassza meg a telepítést.
// v3: a sync.js minden még fel nem küldött tételt pótol (a szinkron előtti régieket is).
// v4: a tételek sorrendje a fogantyúval átrendezhető (order mező).
// v5: csak a lista saját fájljait tárolja (a Firebase-t és a Kiértékelőt nem).
// v6: sima, csúszó átrendezés.
// v7: napi „Ma” kártya (napi.js) és a vasárnapi heti jelzés.
// v8: új blokk.
// v9: a kipipálás ideje (doneAt) is mentődik.
// v10: vásárlási lista a telefonon is (vasarlas.js, külön lista-kulcs a hid-crypto.js-ben).
// v11: a heti terv legfelül (hetiterv.js): a mai sor, az egész hét koppintásra.
// v12: „Kilátásban” jelölés (hajtás ikon): halványan a blokk alján, rövid megjegyzéssel.
// v13: a megjegyzés a tétel neve alá került.
// v14: a heti tervben a kiesett napok is látszanak (csak olvasható).
// v15: horgonymondat a napi kártyán; a gépen beírt napi kártya visszajön a telefonra (daysync).
// v16: visszatéréskor az élő kapcsolat újraindul, így a gépen beírtak újratöltés nélkül megjönnek.
// v17: két új, csak gyűjtő terület a napi kártyán. v18: automatikus heti tételek.
// v19: több felhasználó: a helyi adat fiókhoz kötve; az automatikus tételek a Kiértékelőből jönnek.
// v20: a blokkok és a napi kártya területei a fiók neveiből (sched/config, a Kiértékelőből).
// v21: személyes nevek ki a megjegyzésekből (működés nem változott).
// v22: „este” → „nap”. v23: a párosítás külön dobozban, előbb a bejelentkezés; QR-kódból magától párosít.
// v29: négy napi állapot; a heti kiértékelés jelzése vasárnap reggeltől látszik.
// v30: egyszeri, dátumhoz kötött automatikus tétel (negyedéves felülvizsgálat).
// v31: „Rutinok” és „Nyitott irányok” a napi kártyán. v32: a hét ha–akkor terve a mai sor fölött.
// v33: a „Mi vitte el?” válaszai a fiók neveiből (sched/config tooks).
// v35: a belépésnél kiírja, hogy az alap (belépési) jelszó kell, nem a titkosítási.
// A napi kártya kijelölt gombjai zöldek (a Samsung Internet kényszerített sötétítése miatt).
const CACHE = "hid-lista-v35";
const FILES = ["./", "index.html", "style.css", "kerdes.js", "store.js", "hid-crypto.js", "sync.js", "napi.js", "hetiterv.js", "vasarlas.js", "firebase-config.js", "app.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  // cache: "reload": a böngésző HTTP-gyorsítótárát megkerülve a friss fájlokat tölti le.
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "reload" })))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  // Csak a lista saját fájljai: a Firebase-kéréseket és a Kiértékelő mappáját nem tároljuk.
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || url.pathname.includes("/kiertekelo/")) return;
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match("index.html")))
  );
});

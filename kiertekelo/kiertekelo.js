// Híd Kiértékelő: a Híd artifact laptopos, titkosított utódja.
//
// Adatok (Firestore, minden titkosítva a HidCrypto-val):
//   users/{uid}/meta/keys       -> { publicKey, keyfile }   (kulcs-beallitas.html hozza létre)
//   users/{uid}/meta/hidstate   -> { updatedAt, blob }      (a Kiértékelő saját állapota, csak ez írja)
//   users/{uid}/items/{id}      -> { updatedAt, blob }      (a telefonos lista tételei, itt csak olvassuk)
//   users/{uid}/days/{nap}      -> { updatedAt, blob }      (a telefonos napi „Ma” kártya, itt csak olvassuk)
//   users/{uid}/sched/{hétfő|vaz|config} -> { updatedAt, blob } (a heti terv és a nevek tükre a telefonnak, a lista-kulccsal; csak ez írja)
//   users/{uid}/daysync/{nap}   -> { updatedAt, blob }      (a laptopon beírt napi kártya tükre a telefonnak, a lista-kulccsal; csak ez írja)
//
// A napi kártya a laptopon is kitölthető (state.checkins). A kettőt kérdésenként
// összefésüljük: mindig a később módosított válasz számít (at: { mező: időbélyeg }).
//
// A privát kulcs és a visszafejtett adat alapból csak a memóriában él. Ha a feloldáskor
// bejelölöd a „ne kérje újra” opciót, a (nem exportálható) kulcs 30 napig ennek a
// böngészőnek az IndexedDB-jében marad; a Zárolás gomb ezt is törli.
(() => {
  const REMINDER_DELAY_DAYS = 14;
  // Telefonon (a böngészőben megnyitva) rövidebb a tétlenségi zár, és nincs „30 napig” megjegyzés.
  const IS_PHONE = window.matchMedia("(pointer: coarse)").matches && Math.min(screen.width, screen.height) < 768;
  const IDLE_MIN = IS_PHONE ? 8 : 15;
  const IDLE_MS = IDLE_MIN * 60 * 1000;
  const REMEMBER_MS = 30 * 86400000;
  const TAB_KEY = "hid-kiert-tab";
  const INCOME_RESET_DAY = 5; // ekkor nullázódik a havi bevétel; az addigi összeg az előző hónapé

  const DEFAULT_STATE = {
    identity: "",
    bigGoal: "",
    mediumGoal: "",
    mediumGoalStatus: { achieved: false, achievedDate: null },
    bigGoalsBreakdown: "",
    income: {},              // { forrásazonosító: Ft } (a források: setup.incomeSources)
    restLogs: {},
    health: { items: [] },
    presence: { items: [] },
    relationships: { startDate: null, weekly: {}, daily: {} }, // weekly: { hétfő: { irány: true } }; daily: régi napi követés, csak olvassuk
    ideas: [],
    wishlist: [],
    // --- életirány-követés (2026-09) ---
    trackingStart: null,     // az első nap, amitől a heti anyagok készülnek
    incomeMonth: null,       // "ÉÉÉÉ-HH": melyik hónaphoz tartozik a mostani income
    incomeHistory: {},       // { "ÉÉÉÉ-HH": { forrásazonosító: Ft } }
    plans: [],               // heti tervek, változásonként: [{ from, days, targets, socialDays }]
    checkins: {},            // laptopon kitöltött napi kártyák: { nap: { mező: érték, at: { mező: idő } } }
    reports: {},             // heti anyagok: { hétfő: { v: 2, final, closedAt, closedBy, look, answers, ... } }; v nélkül = régi forma
    reportSeen: null,
    weekPlans: {},           // heti ütemezés: { hétfő: { 1..7: { blokk, kimenet } } }; a hiányzó Blokk a vázból jön
    vazExcelAt: null,        // mikor vette át a heti terv az Excel-vázat (egyszeri átállás)
    jelenlet1At: null,       // mikor állt át a Jelenlét heti célja 1-re (egyszeri átállás)
    offDays: {},             // kiesett napok (betegség stb.): { nap: true }; a célok ezekkel arányosan kisebbek
    alerts: { healthDays: 30, idleWeeks: 2, relDays: 70 },
    // --- fiókonkénti beállítások (2026-11-28, korábban a kódban) ---
    thresholds: { min: 0, midLow: 0, midHigh: 0, big: 0 }, // havi bevételi küszöbök (Ft); új fiókban üresek, a bevezetésben vagy a Személyre szabás fülön adhatók meg
    mediumGoalReminder: "", // a köztes cél elérése után 14 nappal megjelenő emlékeztető
    planNote: "",           // megjegyzés a heti tervhez (a telefonon is látszik)
    autoItems: [],          // automatikus heti tételek a telefonon: [{ id, block, text, dow: 1–7, hour }]
    legacyMovedAt: null,    // mikor került át a fenti tartalom a kódból ebbe a fiókba (egyszeri)
    // --- saját nevek (2026-11-28, 0. c) 1. lépés) ---
    // setup = { blocks[{id, label, color}], areas[{id, label, color, target, social}],
    //           incomeSources[{id, label}], relations[{id, label, desc}], rests[…], tooks[{id, label}], doneAt, step }
    // doneAt = a bevezetés kész (amíg üres, a fülek helyett a bevezetés látszik); step = a bevezetés
    // lépése, ahol abbamaradt (2–5; az 1. lépésnél még nincs setup); modules = modulkapcsolók (lásd moduleOn).
    // setupSeedAt = egyszeri jelző (a meglévő fiókba 2026-11-28-án került a setup). Új fióknál a
    // setup null marad a bevezetésig, addig a NEUTRAL_SETUP nevei látszanak.
    setup: null,
    setupSeedAt: null,
    // --- negyedéves felülvizsgálat (2026-12-22); a területek why (miért) és counts (mi számít érdemi időnek) mezője a setup.areas-ban ---
    bigGoalWhy: "",
    mediumGoalWhy: "",
    // --- heti zárólépés (2026-12-22): { hétfő: { focus, ifText, thenText, skip, feedback } }. A kulcs annak a hétnek a
    // hétfője, AMELYIKRE SZÓL (a kiértékelt hét utáni hét). Külön a weekPlans-től: a visszaállítás nem törli.
    closings: {},
    // --- új fiók csonka első hete (2026-12-22): a hét hétfője, ha a követés nem hétfőn indult. Csak a bevezetés vége
    // írja (obDone); meglévő fióknál null, ott semmi nem változik. ---
    firstWeek: null,
    quarters: {},           // { a negyedév első vasárnapja: { doneAt, decisions: { "area:id" | "relation:id": { choice, goal, … } } } }
  };

  // A heti terv = a heti váz (a Kiértékelőben írható át), minden hét ebből indul, és hetente
  // felülírható (state.weekPlans). Új fiók üres vázzal indul; a heti célok a nevek (setup) kezdőértékei.
  const PLAN_DEFAULT = {
    days: { 1: "", 2: "", 3: "", 4: "", 5: "", 6: "", 7: "" },
    targets: {},
    socialDays: [5, 6, 7],
  };
  const WEEKDAYS = { 1: "Hétfő", 2: "Kedd", 3: "Szerda", 4: "Csütörtök", 5: "Péntek", 6: "Szombat", 7: "Vasárnap" };

  // ---------- nevek: blokkok, területek, bevételi források, kapcsolatok (fiókonként, state.setup) ----------
  // A kódban csak az azonosítók szerepelnek, a nevek a fiók adatában élnek. Jelölők:
  //   blokk:     watch = az Áttekintésben látszik, és a heti anyag szól, ha hetek óta áll
  //   terület:   három, egymást kizáró fajta (2026-12-22): jelölő nélkül rutin (heti cél, szelet a keréken);
  //              open = nyitva tartott (nincs heti cél, a kerék alatt „volt a héten / nem volt”, 2 hét után kérdés);
  //              collect = csak gyűjt (nincs heti cél, nincs a keréken, a heti anyagban „N nap”)
  //              cue = a rutin horgonya: mikor, milyen helyzetben (a heti terv fölött látszik)
  //              since = a felvétel napja; ennél korábbról nem számít érintetlennek
  //              social = ehhez tartoznak a társas napok
  //              recharge = a „feltöltő” szerepű napi állapot (alapból „Feltöltődtem”) ide is számít
  //   mindegyik: hidden = megszüntetve (a régi adat megmarad, csak nem látszik)
  // Új fiók a bevezetésig semleges kezdőnevekkel fut; terület nincs előre megadva, a modulok ki vannak kapcsolva.
  const NEUTRAL_SETUP = {
    modules: { identity: false, income: false, balance: false, wheels: false },
    blocks: [
      { id: "munka", label: "Munka", color: "green", watch: true },
      { id: "otthon", label: "Otthon", color: "blue" },
      { id: "vasarlas", label: "Vásárlás", color: "purple" },
    ],
    areas: [],
    incomeSources: [{ id: "fo", label: "Bevétel" }],
    relations: [],
    tooks: [{ id: "tarsas", label: "társasidő" }, { id: "faradtsag", label: "fáradtság" }, { id: "munka", label: "munka" }, { id: "egyeb", label: "egyéb" }],
  };
  // A „Mi vitte el?” válaszai (2026-12-22), fiókonként átírhatók (setup.tooks). Ez a meglévő fiókoké, amíg
  // nincs a fiók adatában; az új fiók a NEUTRAL_SETUP négy válaszával indul.
  const DEFAULT_TOOKS = [{ id: "tarsas", label: "társasidő" }, { id: "faradtsag", label: "fáradtság" }, { id: "tuloras", label: "túlóra" }, { id: "egyeb", label: "egyéb" }];
  // A 2026-12-21 előtti, régi heti anyagok akkori feliratai: azok szövege nem változhat.
  const TOOK_V1 = { tarsas: "társas", faradtsag: "fáradtság", tuloras: "túlóra", egyeb: "egyéb" };
  // Napi állapotok (2026-12-22): a felajánlott alap mindenkinek ez a négy; fiókonként átírható
  // (setup.rests). Ha a fiók adatában még nincs, ez érvényes; az azonosítók a régi adathoz kellenek.
  //   role: recharge = feltöltő (a „feltöltődés” területbe is számít, zöldes háttér),
  //         warn = figyelmeztető (együtt ≥ 3 nap egy héten → a heti anyag szól), neutral = semleges
  //   warnKind (csak figyelmeztetőnél): overload = túlterhelés, avoid = elkerülés; ettől függ a heti kérdés
  const DEFAULT_RESTS = [
    { id: "pihenes", label: "Feltöltődtem", color: "green", role: "recharge" },
    { id: "dolgoztam", label: "Dolgoztam", color: "gold", role: "neutral" },
    { id: "tulsok", label: "Túl sok volt", color: "purple", role: "warn", warnKind: "overload" },
    { id: "menekules", label: "Elkerültem valamit", color: "danger", role: "warn", warnKind: "avoid" },
  ];
  const WARN_KINDS = [["", "kérdezzen rá"], ["overload", "túlterhelés"], ["avoid", "elkerülés"]];
  const REST_ROLES = [["recharge", "feltöltő"], ["neutral", "semleges"], ["warn", "figyelmeztető"]];
  const ROLE_ICON = { recharge: "battery", neutral: "briefcase", warn: "batteryLow" };
  const ROLE_BG = { recharge: "var(--bg-rest)", neutral: "var(--bg-work)", warn: "var(--bg-flee)" };
  const AREA_ICON = { mernoki: "route", ingatlanpiaci: "sparkle", sport: "dumbbell", nyelv: "chat", jelenlet: "sun", tarsas: "users", munka: "route", pihenes: "sun", tanulas: "sparkle", zene: "chat" };
  const SETUP = () => {
    const s = (state && state.setup) || NEUTRAL_SETUP;
    return s.rests && s.tooks ? s : { ...s, rests: s.rests || DEFAULT_RESTS, tooks: s.tooks || DEFAULT_TOOKS };
  };
  // Modulkapcsolók (2026-12-22, setup.modules). Ha a mező hiányzik, a kész bevezetésű (meglévő) fióknál minden
  // modul be van kapcsolva; új vagy félbehagyott bevezetésű fióknál ki. Csak a megjelenítést szűri: a tárolt adat
  // és a heti anyagok (look, income) teljesek maradnak, visszakapcsolva minden újra látszik.
  const MODULES = [
    ["identity", "Ki vagyok", "Identitás, nagy és köztes cél, és a célok lebontása (Ki vagyok és Utak fül, negyedéves felülvizsgálat).", "Megjelent a „Ki vagyok” fül."],
    ["income", "Bevétel", "Havi bevétel forrásonként, saját küszöbökkel (Utak fül, Áttekintés, heti kiértékelés).", "A források és a küszöbök itt lent, a „Bevétel” résznél állíthatók be."],
    ["balance", "Egyensúly", "Egészség, jelenlét és kapcsolati irányok, határidő nélkül (Egyensúly fül, napi kártya, heti kiértékelés).", "Megjelent az „Egyensúly” fül. A kapcsolati irányok itt lent adhatók meg."],
    ["wheels", "Kerekek", "Élet-kerék az Áttekintésen és teendő-kerék a Jegyzet fülön.", "A kerekek az Áttekintésen és a Jegyzet fülön látszanak."],
  ];
  const moduleOn = (k) => { const s = state && state.setup; return s ? (s.modules ? !!s.modules[k] : !!s.doneAt) : false; };
  // Az ágak ikonja a teendő-keréken (2026-12-22): a választott (blocks[].icon), különben az azonosítóhoz illő,
  // különben a listában az első, amit még egy ág sem használ.
  const BLOCK_ICONS = [["route", "útvonal"], ["home", "ház"], ["heart", "szív"], ["cart", "kosár"], ["book", "könyv"], ["briefcase", "táska"], ["users", "emberek"], ["sparkle", "csillag"], ["sun", "nap"], ["dumbbell", "súlyzó"], ["calendar", "naptár"], ["bulb", "villanykörte"]];
  const BLOCK_ICON = { mernoki: "route", ingatlanpiaci: "home", maganeleti: "heart", napivasarlas: "cart", munka: "briefcase", otthon: "home", vasarlas: "cart", bevasarlas: "cart", tanulas: "book" };
  function blocksAll() {
    const list = SETUP().blocks, own = (b) => (BLOCK_ICONS.some(([k]) => k === b.icon) ? b.icon : BLOCK_ICON[b.id]);
    const used = new Set(list.map(own).filter(Boolean));
    return list.map((b) => {
      const ic = own(b) || (BLOCK_ICONS.find(([k]) => !used.has(k)) || BLOCK_ICONS[0])[0];
      used.add(ic);
      return { k: b.id, label: b.label, c: b.color, icon: ic, watch: !!b.watch, hidden: !!b.hidden };
    });
  }
  const blocksList = () => blocksAll().filter((b) => !b.hidden);
  const areasAll = () => SETUP().areas.map((a) => ({ k: a.id, label: a.label, c: a.color, icon: AREA_ICON[a.id] || "compass", target: Number(a.target) || 0,
    why: a.why || "", counts: a.counts || "", cue: a.cue || "", since: a.since || "", kind: areaKind(a), collect: !!a.collect, social: !!a.social, recharge: !!a.recharge, hidden: !!a.hidden }));
  const AREA_KINDS = [["routine", "rutin"], ["open", "nyitva tartott"], ["collect", "csak gyűjt"]];
  const areaKind = (a) => (a.collect ? "collect" : a.open ? "open" : "routine");
  const areasList = () => areasAll().filter((a) => !a.hidden);
  const wheelAreas = () => areasList().filter((a) => a.kind === "routine"); // a kerék szeletei = a heti céllal mért területek
  const openAreas = () => areasList().filter((a) => a.kind === "open");
  const socialArea = () => areasList().find((a) => a.social) || null;
  const rechargeArea = () => areasList().find((a) => a.recharge) || null;
  const incomeSources = () => (moduleOn("income") ? SETUP().incomeSources.filter((x) => !x.hidden) : []);
  const relationsKept = () => SETUP().relations.filter((x) => !x.hidden); // a modultól függetlenül (a heti anyagok számításához)
  const relationsList = () => (moduleOn("balance") ? relationsKept() : []);
  const restsAll = () => SETUP().rests.map((r) => { const role = ROLE_ICON[r.role] ? r.role : "neutral";
    return { k: r.id, label: r.label, c: r.color, role, warnKind: (role === "warn" && r.warnKind) || null, icon: ROLE_ICON[role], hidden: !!r.hidden }; });
  const restsList = () => restsAll().filter((r) => !r.hidden);
  // Egy nap állapota (a megszüntetett is); ismeretlen azonosítónál semleges, szürke.
  const restOf = (k) => (k && restsAll().find((r) => r.k === k)) || (k ? { k, label: "ismeretlen", c: "gold", role: "neutral", icon: "briefcase", hidden: true } : null);
  // A napi naplóban: a látható állapotok, és a megszüntetettek, ha van rájuk adat.
  const restsShown = (counts) => restsAll().filter((r) => !r.hidden || counts[r.k]);
  const tooksAll = () => SETUP().tooks.map((x) => ({ k: x.id, label: String(x.label || "").trim(), hidden: !!x.hidden }));
  const tooksList = () => tooksAll().filter((x) => !x.hidden && x.label); // a napi kártyán (névtelen gomb nem kell)
  const tookLabel = (k) => { const x = tooksAll().find((y) => y.k === k); return x ? x.label || "(név nélkül)" : "ismeretlen"; };
  // Személyre szabás fül: a választható színek (a telefon is ismeri mind a nyolcat) és a darabszám-korlátok.
  const COLORS = [["green", "zöld"], ["gold", "arany"], ["blue", "kék"], ["purple", "lila"], ["red", "piros"], ["indigo", "indigó"], ["teal", "türkiz"], ["olive", "olíva"]];
  const SETUP_MAX = { blocks: 6, areas: 10, wheel: 8, incomeSources: 3, relations: 2, rests: 5, tooks: 6 };
  const REST_COLORS = [...COLORS, ["danger", "vörös"]];
  const incomeSum = (o) => Object.values(o || {}).reduce((t, v) => t + (Number(v) || 0), 0);
  const PLAN_ANS = { igen: "igen", reszben: "részben", nem: "nem" };
  // anchor = horgonymondat („Mire fogsz emlékezni a mai napból?”), szabad szöveg.
  const CHECK_FIELDS = ["plan", "took", "energy", "areas", "steps", "rest", "irany", "cost", "anchor"]; // steps = kapcsolati irányok, amik felé aznap volt lépés

  // ---------- ikonok (a Híd kézzel rajzolt vonalas ikonjai) ----------
  const ICONS = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    compass: '<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5 13 13l-4.5 2.5L11 11z"/>',
    pen: '<path d="M4 20h4L18.5 9.5a2 2 0 0 0 0-2.8l-1.2-1.2a2 2 0 0 0-2.8 0L4 15v5Z"/>',
    route: '<circle cx="5" cy="6" r="2.3"/><circle cx="19" cy="18" r="2.3"/><path d="M7.3 6H15a3 3 0 0 1 3 3v.5a3 3 0 0 1-3 3H9a3 3 0 0 0-3 3v.8"/>',
    heart: '<path d="M12 20s-7-4.35-9.3-8.8C1.2 8.1 2.9 5 6 5c1.9 0 3.3 1 4 2.3C10.7 6 12.1 5 14 5c3.1 0 4.8 3.1 3.3 6.2C15 15.65 12 20 12 20Z"/>',
    sun: '<circle cx="12" cy="14" r="4"/><path d="M12 3v2M4.2 8.2l1.4 1.4M19.8 8.2l-1.4 1.4M3 15h2M19 15h2M12 21v-2"/>',
    users: '<circle cx="9" cy="8" r="3"/><path d="M2.5 19c0-3 3-5 6.5-5s6.5 2 6.5 5"/><circle cx="18" cy="8.5" r="2.3"/><path d="M15.5 14.3c2.7.4 4.7 2.2 4.7 4.7"/>',
    bulb: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.4 1 1.1 1 1.9v.2h5v-.2c0-.8.4-1.5 1-1.9A6 6 0 0 0 12 3Z"/>',
    check: '<path d="M5 13l4 4L19 7"/>',
    sprout: '<path d="M2 9a10 10 0 1 0 20 0M12 19a10 10 0 0 1 10-10M2 9a10 10 0 0 1 10 10M12 4a9.7 9.7 0 0 1 2.99 7.5M9.01 11.5A9.7 9.7 0 0 1 12 4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.5v.1"/>',
    bell: '<path d="M6 10a6 6 0 0 1 12 0c0 4 1.5 5.5 1.5 5.5H4.5S6 14 6 10Z"/><path d="M9.5 18a2.5 2.5 0 0 0 5 0"/>',
    party: '<path d="M4 20 14 8M12 3l1 2M18 6l2 1M18 15l2 .5"/><path d="M8.5 12.5 4 20l7.5-4.5-2-3Z"/>',
    sparkle: '<path d="M12 3l1.6 5.4L19 10l-5.4 1.6L12 17l-1.6-5.4L5 10l5.4-1.6Z"/>',
    battery: '<rect x="2" y="8" width="16" height="8" rx="2"/><path d="M20 10.5v3"/><path d="M6 12h6"/>',
    batteryLow: '<rect x="2" y="8" width="16" height="8" rx="2"/><path d="M20 10.5v3"/><path d="M6 12h1.5"/>',
    briefcase: '<rect x="3" y="7.5" width="18" height="12" rx="2"/><path d="M8 7.5V6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1.5M3 12.5h18"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2"/>',
    grip: '<path d="M7 8h10M7 12h10M7 16h10"/>',
    home: '<path d="M4 11l8-7 8 7"/><path d="M6 9.5V20h12V9.5M10 20v-6h4v6"/>',
    cart: '<path d="M3 4h3l2.5 11H18l2-8H7"/><circle cx="9.5" cy="19" r="1.5"/><circle cx="17" cy="19" r="1.5"/>',
    book: '<path d="M12 6.5C10 5 7 4.5 4 5v13c3-.5 6 0 8 1.500 2-1.500 5-2 8-1.500V5c-3-.5-6 0-8 1.500ZM12 6.500v13"/>',
    dumbbell: '<path d="M6.5 7v10M17.5 7v10M3.5 9.5v5M20.5 9.5v5M6.5 12h11"/>',
    chat: '<path d="M4 5h16v11H10l-5 4v-4H4z"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    alert: '<path d="M12 4 2.8 19.5h18.4Z"/><path d="M12 10v4.5M12 17v.1"/>',
    print: '<path d="M7 9V4h10v5"/><rect x="3.5" y="9" width="17" height="8" rx="2"/><path d="M7 14h10v6H7z"/>',
    play: '<path d="M8 5.5v13l10-6.5Z"/>',
    pause: '<path d="M9 5.5v13M15 5.5v13"/>',
    sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
    up: '<path d="M6 15l6-6 6 6"/>',
    down: '<path d="M6 9l6 6 6-6"/>',
    gear: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="6.5"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  };
  const icon = (n, cls = "icon") => `<svg viewBox="0 0 24 24" class="${cls}" aria-hidden="true">${ICONS[n]}</svg>`;


  const TABS = [
    { k: "overview", label: "Áttekintés", icon: "grid" },
    { k: "identity", label: "Ki vagyok", icon: "compass", mod: "identity" },
    { k: "log", label: "Napi napló", icon: "pen" },
    { k: "weekly", label: "Heti", icon: "calendar" },
    { k: "paths", label: "Utak", icon: "route" },
    { k: "balance", label: "Egyensúly", icon: "heart", mod: "balance" },
    { k: "ideas", label: "Ötletek", icon: "bulb" },
    { k: "notes", label: "Jegyzet", icon: "list" },
    { k: "custom", label: "Személyre szabás", icon: "sliders" },
    { k: "settings", label: "Beállítások", icon: "gear" },
  ];

  // ---------- segédfüggvények ----------
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const say = (node, t, cls = "") => { node.className = "out " + cls; node.textContent = t; };
  const ms = (t0) => Math.round(performance.now() - t0) + " ms";
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  // Helyi dátum (nem UTC), hogy éjfél és hajnali 2 között se a tegnapi napra írjon.
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const todayStr = () => ymd(new Date());
  const fmtDate = (s) => (s ? new Date(s + "T00:00:00").toLocaleDateString("hu-HU", { year: "numeric", month: "2-digit", day: "2-digit" }) : "");
  const fmtStamp = (t) => (t ? new Date(t).toLocaleString("hu-HU", { dateStyle: "short", timeStyle: "short" }) : "");
  const fmtHUF = (n) => (Number(n) || 0).toLocaleString("hu-HU") + " Ft";
  // Ezres tagolás szóközzel (550000 → "550 000"); 0 vagy üres → üres mező.
  const fmtThousands = (n) => (Number(n) ? String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, " ") : "");
  const daysSince = (s) => (s ? Math.round((new Date(todayStr() + "T00:00:00") - new Date(s + "T00:00:00")) / 86400000) : null);
  // A bevételi sáv a nagy cél 130%-áig ér.
  const T = () => state.thresholds;
  const hasThresholds = () => Number(T().big) > 0; // új fiókban a küszöbök üresen indulnak
  const pct = (v) => Math.min(100, Math.max(0, (v / (Math.max(1, Number(T().big) || 0) * 1.3)) * 100));
  function weekKey(d = new Date()) {
    const m = new Date(d);
    m.setDate(d.getDate() + ((d.getDay() === 0 ? -6 : 1) - d.getDay()));
    return ymd(m);
  }
  const parseDay = (s) => new Date(s + "T00:00:00");
  const addDays = (s, n) => { const d = parseDay(s); d.setDate(d.getDate() + n); return ymd(d); };
  const isoDow = (s) => { const g = parseDay(s).getDay(); return g === 0 ? 7 : g; }; // 1 = hétfő … 7 = vasárnap
  const weekDays = (monday) => [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(monday, i));
  const fmtShort = (s) => parseDay(s).toLocaleDateString("hu-HU", { month: "short", day: "numeric" });
  // A bevétel hónapja: 5-e előtt még az előző hónaphoz folyik be.
  function incomeMonthKey(d = new Date()) {
    const m = new Date(d.getFullYear(), d.getMonth() - (d.getDate() < INCOME_RESET_DAY ? 1 : 0), 1);
    return `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}`;
  }
  const fmtMonth = (k) => new Date(k + "-01T00:00:00").toLocaleDateString("hu-HU", { year: "numeric", month: "long" });
  const round1 = (n) => Math.round(n * 10) / 10;
  function deepMerge(base, extra) {
    const out = { ...base };
    for (const k of Object.keys(extra || {})) {
      const a = base[k], b = extra[k];
      out[k] = b && typeof b === "object" && !Array.isArray(b) && a && typeof a === "object" && !Array.isArray(a) ? deepMerge(a, b) : b;
    }
    return out;
  }
  const clone = (o) => JSON.parse(JSON.stringify(o));

  // ---------- megjegyzett kulcs (IndexedDB, opcionális) ----------
  const KeyStore = {
    db() {
      return new Promise((res, rej) => {
        const r = indexedDB.open("hid-kiertekelo", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("k");
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    },
    async run(mode, fn) {
      const db = await this.db();
      return new Promise((res) => {
        const req = fn(db.transaction("k", mode).objectStore("k"));
        req.onsuccess = () => res(req.result ?? null);
        req.onerror = () => res(null);
      });
    },
    get() { return this.run("readonly", (s) => s.get("key")).catch(() => null); },
    set(v) { return this.run("readwrite", (s) => s.put(v, "key")).catch(() => null); },
    clear() { return this.run("readwrite", (s) => s.delete("key")).catch(() => null); },
  };

  // ---------- futási állapot ----------
  const DEMO = location.hostname === "localhost" && (location.hash === "#demo" || location.hash === "#demo-uj"); // csak helyi felülettesztre
  const DEMO_NEW = DEMO && location.hash === "#demo-uj"; // új fiók: üres adat, a bevezetéssel
  let auth = null, db = null;
  if (!DEMO) {
    firebase.initializeApp(window.FIREBASE_CONFIG);
    auth = firebase.auth();
    db = firebase.firestore();
  }

  let user = null, publicKey = null, keyfile = null, privateKey = null, remembered = false;
  let state = null, items = new Map(), phoneDays = new Map();
  let listKey = null, shopItems = new Map(), shopState = "unknown", shopCode = null, showCode = false, unsubShop = null;
  let itemsLoaded = false, daysLoaded = false, logDay = null, reportWeek = null, planOpen = false, quarterOpen = false, schedWeek = null;
  let unsubItems = null, unsubState = null, unsubDays = null, idleTimer = null, saveTimer = null, lastSavedAt = 0, savePromise = null;
  let tab = "overview", jegyzetDone = false, lookMore = false; // lookMore: a „További jelzések” nyitva van-e
  const timing = {};
  try { const t = localStorage.getItem(TAB_KEY); if (TABS.some((x) => x.k === t)) tab = t; } catch {}

  const userRef = () => db.collection("users").doc(user.uid);

  function show(which) {
    $("#loginGate").hidden = which !== "login";
    $("#lockGate").hidden = which !== "lock";
    $("#app").hidden = which !== "app";
    if (which !== "app") document.body.style.backgroundColor = "";
  }

  // ---------- bejelentkezés ----------
  $("#loginForm").onsubmit = async (e) => {
    e.preventDefault();
    say($("#loginOut"), "Belépés…");
    try { await auth.signInWithEmailAndPassword($("#email").value.trim(), $("#pw").value); $("#pw").value = ""; }
    catch { say($("#loginOut"), "Hibás e-mail vagy jelszó (vagy nincs internet).", "bad"); }
  };
  $("#logoutBtn").onclick = async () => { await lock(true); auth.signOut(); };

  if (auth) auth.onAuthStateChanged(async (u) => {
    await lock(false);
    user = u; keyfile = null; publicKey = null;
    if (!u) return show("login");
    show("lock");
    $("#lockWho").textContent = "Bejelentkezve: " + u.email;
    say($("#unlockOut"), "Kulcs betöltése…");
    try {
      const snap = await userRef().collection("meta").doc("keys").get();
      if (!snap.exists || !snap.data().keyfile) return say($("#unlockOut"), "Ehhez a fiókhoz még nincs kulcs. Előbb a kulcs-beallitas.html oldalon hozd létre.", "bad");
      keyfile = snap.data().keyfile;
      publicKey = await HidCrypto.importPublicKey(snap.data().publicKey);
    } catch (err) { return say($("#unlockOut"), "Nem sikerült elérni az adatbázist: " + err.message, "bad"); }
    const saved = await KeyStore.get();
    if (saved && saved.uid === u.uid && saved.exp > Date.now() && saved.key) {
      privateKey = saved.key; remembered = true;
      timing.unlock = "megjegyzett kulcs";
      say($("#unlockOut"), "");
      return openApp();
    }
    say($("#unlockOut"), "");
    $("#encPw").focus();
  });

  // ---------- feloldás / zárolás ----------
  async function unlock(fn, input) {
    if (!keyfile) return;
    say($("#unlockOut"), "Feloldás… (a jelszó ellenőrzése szándékosan lassú, pár másodperc is lehet)");
    const t0 = performance.now();
    try {
      privateKey = await fn(keyfile, input.value);
      input.value = "";
      timing.unlock = ms(t0);
      remembered = $("#remember").checked;
      if (remembered) await KeyStore.set({ key: privateKey, uid: user.uid, exp: Date.now() + REMEMBER_MS });
      say($("#unlockOut"), "");
      openApp();
    } catch (err) { say($("#unlockOut"), err.message, "bad"); }
  }
  $("#unlockForm").onsubmit = (e) => { e.preventDefault(); unlock(HidCrypto.unlockWithPassword, $("#encPw")); };
  $("#recForm").onsubmit = (e) => { e.preventDefault(); unlock(HidCrypto.unlockWithRecovery, $("#recKey")); };

  // forget=true: a gépen megjegyzett kulcsot is törli (Zárolás gomb, kijelentkezés).
  async function lock(forget) {
    await flushSave();
    await Promise.all(Object.keys(shopTimers).map((id) => { clearTimeout(shopTimers[id]); delete shopTimers[id]; return shopPut(shopItems.get(id)); }));
    if (unsubShop) { unsubShop(); unsubShop = null; }
    listKey = null; shopItems = new Map(); shopState = "unknown"; shopCode = null; showCode = false;
    if (unsubItems) { unsubItems(); unsubItems = null; }
    if (unsubState) { unsubState(); unsubState = null; }
    if (unsubDays) { unsubDays(); unsubDays = null; }
    clearTimeout(idleTimer);
    privateKey = null; state = null; items = new Map(); phoneDays = new Map(); remembered = false;
    itemsLoaded = false; daysLoaded = false;
    Object.keys(timing).forEach((k) => delete timing[k]);
    $("#view").replaceChildren();
    if (forget) await KeyStore.clear();
    if (user) { show("lock"); $("#encPw").focus(); }
  }
  $("#lockBtn").onclick = () => lock(true);

  // ---------- adatmentés letöltése (csak olvas, semmit nem ír a fiókba) ----------
  // Egy JSON-fájl: „olvashato” = visszafejtve (személyes adat, a gépen maradjon!), „nyers” = a Firestore
  // dokumentumai változatlanul, titkosítva (ebből a fiók pontosan visszaállítható).
  async function buildBackup() {
    const out = { app: "A Híd – adatmentés", keszult: new Date().toISOString(), fiok: DEMO ? "demó" : user.email, olvashato: {}, nyers: {}, hibak: [] };
    if (DEMO) {
      out.olvashato = { allapot: state, tetelek: [...items.values()], napok: Object.fromEntries(phoneDays), vasarlas: [...shopItems.values()] };
      return out;
    }
    const key = privateKey;
    const read = async (name, how) => {
      const snap = await userRef().collection(name).get();
      out.nyers[name] = {}; out.olvashato[name] = {};
      await Promise.all(snap.docs.map(async (doc) => {
        const d = doc.data();
        out.nyers[name][doc.id] = d;
        if (!how || !d.blob) return;
        try { out.olvashato[name][doc.id] = how === "fo" ? await HidCrypto.decryptItem(key, d.blob) : await HidCrypto.openObj(listKey, d.blob); }
        catch { out.hibak.push(`${name}/${doc.id}`); }
      }));
    };
    await read("meta", null);
    if (out.nyers.meta.hidstate) {
      try { out.olvashato.allapot = await HidCrypto.decryptItem(key, out.nyers.meta.hidstate.blob); } catch { out.hibak.push("meta/hidstate"); }
    }
    if (out.nyers.meta[BACKUP_DOC]) {
      try { out.olvashato.allapotSetupElott = await HidCrypto.decryptItem(key, out.nyers.meta[BACKUP_DOC].blob); } catch { out.hibak.push("meta/" + BACKUP_DOC); }
    }
    delete out.olvashato.meta;
    await read("items", "fo");
    await read("days", "fo");
    for (const name of ["shop", "sched", "daysync"]) await read(name, listKey ? "lista" : null);
    if (!listKey) out.hibak.push("a vásárlási lista, a heti terv tükre és a napi kártya tükre csak titkosítva (nincs lista-kulcs)");
    return out;
  }
  // A Beállítások fül „Mentés letöltése” gombja.
  let backupBusy = false;
  async function runBackup() {
    if (backupBusy) return;
    if (!privateKey && !DEMO) return alert("A mentéshez előbb oldd fel a Kiértékelőt.");
    const p = (n) => String(n).padStart(2, "0"), d = new Date();
    const name = `hid-adatmentes_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.json`;
    // A mentési ablakot a kattintás pillanatában kell kérni (később a böngésző már nem engedi),
    // ezért előbb a hely, utána az adatok összegyűjtése.
    let handle = null;
    if (window.showSaveFilePicker) {
      try { handle = await showSaveFilePicker({ id: "hid-mentes", suggestedName: name, types: [{ description: "Híd adatmentés", accept: { "application/json": [".json"] } }] }); }
      catch (e) { if (e && e.name === "AbortError") return; handle = null; } // mégse → kilép; más hiba → sima letöltés
    }
    const dlNote = handle ? "" : "\n(A fájl a Letöltések mappába került; onnan tedd át a Hid-lista\\_mentes\\adatok mappába.)";
    backupBusy = true; render();
    try {
      const data = await buildBackup();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      if (handle) {
        const w = await handle.createWritable(); await w.write(blob); await w.close();
      } else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob); a.download = name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      }
      const o = data.olvashato, n = (x) => Object.keys(x || {}).length;
      const counts = DEMO ? "" : `\n\nBenne: ${n(o.items)} jegyzettétel, ${n(o.days)} napi kártya (telefon), ${n(o.allapot && o.allapot.checkins)} napi kártya (gép), ${n(o.shop)} vásárlási tétel, ${n(o.sched)} heti terv.`;
      const warn = data.hibak.length ? `\n\nFigyelem, ezek csak titkosítva kerültek bele:\n– ${data.hibak.join("\n– ")}` : "";
      setSaveStatus("Mentés kész: " + name, !!data.hibak.length);
      alert(`Mentés kész: ${name}${counts}${warn}${dlNote}`);
    } catch (e) {
      setSaveStatus("A mentés nem sikerült", true);
      alert("A mentés nem sikerült: " + (e && (e.message || e.name) || e) + "\n\nSemmi nem változott a fiókodban.");
    } finally { backupBusy = false; render(); }
  }

  function bumpIdle() {
    if (!privateKey || remembered) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(async () => { await lock(false); say($("#unlockOut"), `${IDLE_MIN} perc tétlenség után automatikusan zárolva.`); }, IDLE_MS);
  }
  if (IS_PHONE) { $("#remember").checked = false; $("#remember").parentElement.hidden = true; }
  ["pointerdown", "keydown", "wheel"].forEach((ev) => document.addEventListener(ev, bumpIdle, { passive: true }));

  // ---------- betöltés, élő frissítés ----------
  function openApp() {
    show("app");
    bumpIdle();
    $("#today").textContent = fmtDate(todayStr());
    setSaveStatus("Betöltés…");
    const key = privateKey;
    const t0 = performance.now();

    unsubState = userRef().collection("meta").doc("hidstate").onSnapshot(async (snap) => {
      if (key !== privateKey || snap.metadata.hasPendingWrites) return;
      if (!snap.exists) {
        if (state) return;
        state = freshState();
        prepareState();
        timing.state = "új, üres állapot";
        render(); scheduleSave();
        return;
      }
      const d = snap.data();
      if (state && (d.updatedAt === lastSavedAt || saveTimer)) return; // a saját mentésünk, vagy épp gépelsz
      try {
        const tDec = performance.now();
        const obj = await HidCrypto.decryptItem(key, d.blob);
        if (key !== privateKey) return;
        if (!timing.state) timing.state = ms(tDec);
        // A „saját nevek” átállás előtt a régi állapot változatlan másolata.
        const canSeed = obj.setupSeedAt ? true : await backupBeforeSetup(d);
        if (key !== privateKey) return;
        state = deepMerge(clone(DEFAULT_STATE), obj);
        lastSavedAt = d.updatedAt;
        setSaveStatus("Mentve: " + fmtStamp(d.updatedAt));
        if (prepareState(canSeed)) scheduleSave();
        render();
        mirrorSched();
        mirrorDays();
      } catch { setSaveStatus("A mentett állapot nem fejthető vissza.", true); }
    }, (err) => setSaveStatus("Olvasási hiba: " + err.message, true));

    let first = true;
    unsubItems = userRef().collection("items").onSnapshot(async (snap) => {
      if (key !== privateKey) return;
      const tDec = performance.now();
      const changes = snap.docChanges();
      await Promise.all(changes.map(async (ch) => {
        const id = ch.doc.id;
        if (ch.type === "removed") return items.delete(id);
        const d = ch.doc.data();
        try {
          const o = await HidCrypto.decryptItem(key, d.blob);
          items.set(id, { id, block: o.block, text: o.text, done: !!o.done, doneAt: o.doneAt ?? null, deleted: !!o.deleted, order: o.order, later: !!o.later, note: o.note || "", updatedAt: d.updatedAt });
        } catch { items.set(id, { id, error: true, updatedAt: d.updatedAt }); }
      }));
      if (key !== privateKey) return;
      if (first) { timing.items = `${changes.length} tétel: ${ms(t0)} (ebből visszafejtés ${ms(tDec)})`; first = false; itemsLoaded = true; }
      if (state && !isTyping() && (tab === "overview" || tab === "notes" || tab === "weekly")) render();
      renderTiming();
    }, () => {});

    // A telefonos napi kártyák (csak olvassuk; a telefon írja őket).
    unsubDays = userRef().collection("days").onSnapshot(async (snap) => {
      if (key !== privateKey) return;
      await Promise.all(snap.docChanges().map(async (ch) => {
        const id = ch.doc.id;
        if (ch.type === "removed") return phoneDays.delete(id);
        try { phoneDays.set(id, await HidCrypto.decryptItem(key, ch.doc.data().blob)); } catch { /* sérült bejegyzés: kihagyjuk */ }
      }));
      if (key !== privateKey) return;
      daysLoaded = true;
      if (state && !isTyping()) render();
    }, () => { daysLoaded = true; });

    loadShop(key);
  }
  const isTyping = () => { const a = document.activeElement; return a && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && a.type !== "checkbox")); };

  // ---------- mentés (titkosítva, kis késleltetéssel) ----------
  function setSaveStatus(t, bad) { const n = $("#saveStatus"); n.textContent = t; n.classList.toggle("bad", !!bad); }
  function scheduleSave() {
    if (DEMO) return setSaveStatus("Demó: nincs mentés");
    clearTimeout(saveTimer);
    setSaveStatus("Mentés…");
    saveTimer = setTimeout(doSave, 700);
  }
  async function doSave() {
    clearTimeout(saveTimer); saveTimer = null;
    if (!state || !publicKey || !user) return;
    const snapshot = clone(state);
    const run = (async () => {
      try {
        const blob = await HidCrypto.encryptItem(publicKey, snapshot);
        const updatedAt = Date.now();
        lastSavedAt = updatedAt;
        await userRef().collection("meta").doc("hidstate").set({ updatedAt, blob });
        setSaveStatus("Mentve: " + fmtStamp(updatedAt));
      } catch (e) { setSaveStatus("A mentés nem sikerült — próbáld újra.", true); }
    })();
    savePromise = run;
    await run;
  }
  async function flushSave() {
    if (saveTimer) await doSave();
    else if (savePromise) await savePromise;
  }
  window.addEventListener("beforeunload", (e) => { if (saveTimer) { doSave(); e.preventDefault(); e.returnValue = ""; } });

  function mutate(fn, rerender = true) {
    fn(state);
    scheduleSave();
    if (rerender) render();
  }

  let flashTimer = null;
  function flash(msg, dur = 2200) {
    const f = $("#flash");
    f.innerHTML = icon("info", "icon icon-sm") + " " + esc(msg);
    f.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { f.hidden = true; }, dur);
  }

  // ---------- számítások (a Híd képletei) ----------
  function todoSummary(k) {
    const list = [...items.values()].filter((i) => !i.error && !i.deleted && i.block === k);
    // A „Kilátásban” tételek (later) nem terhelnek: nem számítanak a nyitottakba, csak külön, semlegesen.
    const later = list.filter((i) => !i.done && i.later);
    const open = list.filter((i) => !i.done && !i.later);
    const editedThisWeek = list.filter((i) => !i.later && i.updatedAt && Date.now() - i.updatedAt <= 7 * 86400000).length;
    return { open, later, total: list.length, doneCount: list.filter((i) => i.done).length, editedThisWeek };
  }
  // Új fiók: üres állapot, a régi egyszeri átállások nélkül.
  function freshState() {
    const st = clone(DEFAULT_STATE), now = Date.now();
    st.relationships.startDate = todayStr();
    st.vazExcelAt = now; st.jelenlet1At = now; st.legacyMovedAt = now; st.setupSeedAt = now;
    return st;
  }
  // Az átállás előtti állapot változatlan másolata (a titkosított blob bájtra pontosan), egy külön
  // dokumentumba. Ha már van ilyen, nem írja felül. Hamisat ad, ha nem sikerült: akkor nincs átállás.
  const BACKUP_DOC = "hidstate-setup-elott";
  async function backupBeforeSetup(d) {
    try {
      const ref = userRef().collection("meta").doc(BACKUP_DOC);
      if (!(await ref.get()).exists) await ref.set({ updatedAt: d.updatedAt, savedAt: Date.now(), blob: d.blob });
      return true;
    } catch { return false; }
  }
  // ---------- előkészítés: új mezők, bevétel-hónap váltás ----------
  // Igazat ad vissza, ha változtatott valamin (akkor menteni kell).
  function prepareState(canSeed = true) {
    let changed = false;
    if (!state.trackingStart) { state.trackingStart = todayStr(); changed = true; }
    if (!state.plans.length) {
      const targets = Object.fromEntries(wheelAreas().map((a) => [a.k, a.target]));
      state.plans = [{ from: weekKey(parseDay(state.trackingStart)), ...clone(PLAN_DEFAULT), targets }]; changed = true;
    }
    // Régi egyszeri átállások (heti váz az Excelből, Jelenlét 2 → 1): a meglévő fiókban már
    // lefutottak, az eredményük az adatban van. Itt már csak a jelzőt pótoljuk.
    if (!state.vazExcelAt) { state.vazExcelAt = Date.now(); changed = true; }
    if (!state.jelenlet1At) {
      const cur = weekKey();
      let p = state.plans[state.plans.length - 1];
      if (p.targets.jelenlet !== 1) {
        if (p.from < cur) { p = { ...clone(p), from: cur }; state.plans.push(p); }
        p.targets = { ...p.targets, jelenlet: 1 };
      }
      state.jelenlet1At = Date.now();
      changed = true;
    }
    // A régen a kódban lévő személyes tartalom 2026-11-28-án átkerült a meglévő fiókba, a kódból
    // törölve. Itt már csak a jelzőt pótoljuk.
    if (!state.legacyMovedAt) { state.legacyMovedAt = Date.now(); changed = true; }
    // Saját nevek: a meglévő fiókba 2026-11-28-án egyszer bekerültek (előtte másolat a régi
    // állapotról), a kódból törölve. Itt már csak a jelzőt pótoljuk, a setup-hoz nem nyúlunk.
    if (!state.setupSeedAt && canSeed) { state.setupSeedAt = Date.now(); changed = true; }
    const m = incomeMonthKey();
    if (!state.incomeMonth) { state.incomeMonth = m; changed = true; }
    else if (state.incomeMonth !== m) {
      // Hónapváltás (5-én): az eddigi összeg az előző hónaphoz kerül, a mező nullázódik.
      // Kikapcsolt Bevétel modulnál az üres hónap nem kerül az előzményekbe.
      if (moduleOn("income") || incomeSum(state.income)) state.incomeHistory[state.incomeMonth] = Object.fromEntries(Object.entries(state.income).map(([k, v]) => [k, Number(v) || 0]));
      state.income = Object.fromEntries(SETUP().incomeSources.filter((x) => !x.hidden).map((x) => [x.id, 0]));
      state.incomeMonth = m;
      changed = true;
    }
    return changed;
  }

  // ---------- napi kártya: a telefonos és a laptopos bejegyzés összefésülése ----------
  function planFor(day) {
    let p = state.plans[0];
    for (const x of state.plans) if (x.from <= day) p = x;
    return p || { from: day, ...PLAN_DEFAULT };
  }
  // Egy hét ütemezése: a hetente beírt Blokk, vagy ha arra a napra nincs, a váz.
  function weekSchedule(monday) {
    const wp = state.weekPlans[monday] || {}, vaz = planFor(monday).days;
    return [1, 2, 3, 4, 5, 6, 7].map((n) => ({ blokk: wp[n] && wp[n].blokk != null ? wp[n].blokk : vaz[n] || "", kimenet: (wp[n] && wp[n].kimenet) || "" }));
  }
  const blockFor = (day) => weekSchedule(weekKey(parseDay(day)))[isoDow(day) - 1].blokk;
  function checkin(day) {
    const out = {}, at = {};
    const lap = state.checkins[day], ph = phoneDays.get(day);
    for (const f of CHECK_FIELDS) {
      const lt = lap && lap.at && lap.at[f] != null ? lap.at[f] : -1;
      const pt = ph && ph.at && ph.at[f] != null ? ph.at[f] : -1;
      if (lt < 0 && pt < 0) continue;
      out[f] = (pt > lt ? ph : lap)[f];
      at[f] = Math.max(lt, pt);
    }
    if (at.rest == null && state.restLogs[day]) out.rest = state.restLogs[day]; // a régi Napi napló bejegyzései
    return out;
  }
  const isFilled = (ci) => CHECK_FIELDS.some((f) => ci[f] != null && !(Array.isArray(ci[f]) && !ci[f].length));
  function dayAreas(ci) {
    const s = new Set(ci.areas || []);
    const ra = rechargeArea();
    if (ra && ci.rest && restOf(ci.rest).role === "recharge") s.add(ra.k); // a feltöltő nap a „feltöltődés” területbe számít
    return s;
  }
  // Kiesett napok (betegség stb.): ezeken a napokon a terv nem kérhető számon, ezért a heti
  // célok a megmaradt napok arányában kisebbek (pl. 2 kiesett nap → 5/7 rész, kerekítve).
  const offIn = (days) => days.filter((d) => state.offDays[d]);
  const scaleTargets = (targets, offCount) => offCount
    ? Object.fromEntries(Object.entries(targets).map(([k, t]) => [k, Math.round((t * (7 - offCount)) / 7)]))
    : targets;
  const daysBetween = (a, b) => Math.round((parseDay(b) - parseDay(a)) / 86400000);

  function statsFor(days) {
    const areas = Object.fromEntries(areasAll().map((a) => [a.k, 0]));
    const sa = socialArea();
    const plan = { igen: 0, reszben: 0, nem: 0 }, took = [], rest = Object.fromEntries(restsAll().map((r) => [r.k, 0])), energy = [];
    const social = { n: 0, offPlan: 0, irany: { igen: 0, jolesett: 0 }, cost: { ido: 0, penz: 0, fokusz: 0 } };
    let filled = 0;
    for (const d of days) {
      const ci = checkin(d);
      if (isFilled(ci)) filled++;
      dayAreas(ci).forEach((k) => { if (k in areas) areas[k]++; });
      if (ci.plan in plan) plan[ci.plan]++;
      if (ci.plan === "reszben" || ci.plan === "nem") took.push({ day: d, plan: ci.plan, reasons: ci.took || [] });
      if (ci.rest) rest[ci.rest] = (rest[ci.rest] || 0) + 1;
      energy.push(typeof ci.energy === "number" ? ci.energy : null);
      if (sa && (ci.areas || []).includes(sa.k)) {
        social.n++;
        if (!planFor(d).socialDays.includes(isoDow(d))) social.offPlan++;
        if (ci.irany in social.irany) social.irany[ci.irany]++;
        (ci.cost || []).forEach((c) => { if (c in social.cost) social.cost[c]++; });
      }
    }
    const ev = energy.filter((x) => x != null);
    return { areas, plan, took, rest, energy, energyAvg: ev.length ? ev.reduce((a, b) => a + b, 0) / ev.length : null, social, filled };
  }

  // ---------- heti anyag ----------
  // Egy hét anyaga vasárnap 0:00-tól hétfő éjfélig nyitva van (minden rajzoláskor újraszámolódik, a
  // válaszok megmaradnak), utána lezárul: a „Lezárom a hetet” gombbal, vagy magától. Szerver nincs,
  // ezért a magától lezárás ténylegesen a keddi vagy későbbi első megnyitáskor történik.
  // v: 2 = az új forma (look, answers); a v nélküli, régi anyagok lezárt múlt: a régi formában maradnak.
  function reportDue(monday) {
    const sunday = addDays(monday, 6), today = todayStr();
    if (today < sunday) return null;
    return today <= addDays(sunday, 1) ? "open" : "closed";
  }
  // Egy heti anyag válaszolható-e még (éjfél után nyitva maradt lapon se lehessen).
  // Új fiók csonka első hete: ha csak a vasárnap van benne, nem készül róla kiértékelés; különben készül, de
  // „terv alatt” jelzés nélkül.
  const firstWeekSkipped = () => !!state.firstWeek && isoDow(state.trackingStart) === 7;
  const isOpenReport = (r) => !!r && r.v === 2 && !r.final && reportDue(r.week) === "open";
  const byWeekDesc = (a, b) => (a.week < b.week ? 1 : -1);
  function ensureReports() {
    if (!state || !state.trackingStart || !daysLoaded || !itemsLoaded) return false;
    let changed = false;
    const cur = weekKey();
    let w = firstWeekSkipped() ? addDays(state.firstWeek, 7) : weekKey(parseDay(state.trackingStart));
    for (let guard = 0; w <= cur && guard < 200; guard++, w = addDays(w, 7)) {
      const due = reportDue(w), old = state.reports[w];
      if (!due || (old && old.final)) continue;
      const nr = buildReport(w, old && old.answers);
      if (due === "closed") Object.assign(nr, { final: true, closedAt: Date.now(), closedBy: "auto" });
      if (!old || JSON.stringify({ ...old, generatedAt: 0 }) !== JSON.stringify({ ...nr, generatedAt: 0 })) { state.reports[w] = nr; changed = true; }
    }
    // Késve kitöltött vasárnapi kártya: a legutóbbi lezárt hétnél csak a napi adatból jövő számok
    // frissülnek, a jelzések és a válaszok nem. Nem a lezárás idejéhez mérünk, mert egy offline telefonon
    // a lezárás előtt kitöltött kártya is jöhet később: azt nézzük, bővült-e a vasárnapi kártya.
    const last = Object.values(state.reports).filter((r) => r.final).sort(byWeekDesc)[0];
    if (last && last.v === 2) {
      const stamp = cardStamp(addDays(last.week, 6));
      if (stamp > (last.sundayStamp || 0)) { Object.assign(last, dayNumbers(last.week), { sundayStamp: stamp }); changed = true; }
    }
    return changed;
  }
  // Egy napi kártya időbélyegeinek összege: minden új vagy módosított válasz növeli, és sosem csökken.
  function cardStamp(day) {
    const lap = (state.checkins[day] || {}).at || {}, ph = (phoneDays.get(day) || {}).at || {};
    return CHECK_FIELDS.reduce((t, f) => t + Math.max(Number(lap[f]) || 0, Number(ph[f]) || 0), 0);
  }
  // A napi kártyákból jövő számok, és a hét története (a napi horgonymondatok, az üres napok kimaradnak).
  function dayNumbers(monday) {
    const days = weekDays(monday);
    return { ...statsFor(days), story: days.map((d) => ({ day: d, text: checkin(d).anchor })).filter((x) => x.text) };
  }
  const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
  // A megelőző n hét energiaátlagai (csak a követés kezdete óta, és csak ahol van adat).
  const energyBefore = (monday, n) => Array.from({ length: n }, (_, i) => addDays(monday, -7 * (i + 1)))
    .filter((w) => addDays(w, 6) >= state.trackingStart).map((w) => statsFor(weekDays(w)).energyAvg).filter((x) => x != null);
  // Gyenge hét: legalább 0,5-tel a saját megelőző 4 hetének átlaga alatt. 4 hét adat nélkül nem jelez.
  function weakEnergy(monday) {
    const avg = statsFor(weekDays(monday)).energyAvg, prev = energyBefore(monday, 4);
    return avg != null && prev.length === 4 && mean(prev) - avg >= 0.5 - 1e-9;
  }
  const alertLimits = () => Object.fromEntries(Object.entries(state.alerts).map(([k, v]) => [k, Math.max(1, Number(v) || 1)]));
  // Ami a régi és az új anyagban közös.
  function reportBase(monday) {
    const plan = planFor(monday), offDays = offIn(weekDays(monday));
    const month = incomeMonthKey(parseDay(addDays(monday, 6)));
    const inc = month === state.incomeMonth ? state.income : state.incomeHistory[month];
    return {
      generatedAt: Date.now(), week: monday, planDays: plan.days, schedule: weekSchedule(monday),
      targets: scaleTargets(plan.targets, offDays.length), offDays, ...dayNumbers(monday),
      income: { month, open: month === state.incomeMonth, total: inc ? incomeSum(inc) : null },
      // A teendő-kerék állapota (nyitott tételek blokkonként), hogy később látszódjon az íve.
      todos: Object.fromEntries(blocksList().map((b) => { const s = todoSummary(b.k); return [b.k, { open: s.open.length, later: s.later.length, score: loadScore(s) }]; })),
    };
  }
  function buildReport(monday, answers) {
    const base = reportBase(monday);
    return { v: 2, final: false, ...base, energyPrev: mean(energyBefore(monday, 4)), ...lookAt(monday, base), answers: answers || {}, sundayStamp: cardStamp(addDays(monday, 6)) };
  }

  // „Erre érdemes ránézni”: a jelzések szerkezettel tárolódnak, a kérdés szövege rajzoláskor készül
  // (lookText). Sorrend: a fajták szintje, azonos szinten a legrégebben érintetlen, majd a Személyre
  // szabás sorrendje.
  const LOOK_LEVEL = { area: 1, open: 1, relation: 1, warn: 2, energy: 3, health: 4, list: 5, under: 6 };
  const LOOK_MAIN = 3; // ennyi látszik, a többi a „További jelzések” alatt
  function lookAt(monday, st) {
    const sunday = addDays(monday, 6), A = alertLimits(), goals = planFor(monday).targets;
    const look = [], ok = [];
    // Türelem a vasárnapra: amíg tart, és nincs még rajta terület jelölve, a hiányzó egy nap nem jelzés,
    // és az „érintetlen” két hete szombatig számít. Kiesett vasárnapra nincs mire várni.
    const grace = todayStr() === sunday && !state.offDays[sunday] && !(checkin(sunday).areas || []).length;

    // Rutinok a heti célhoz képest (a szüneteltetett, 0 célú terület nem jelez). A nyitva tartott csak
    // akkor jelez, ha hetek óta érintetlen; a „csak gyűjt” soha.
    const windowEnd = grace ? addDays(sunday, -1) : sunday, windowStart = addDays(windowEnd, 1 - A.idleWeeks * 7);
    const last = {}; // terület → az utolsó nap, amikor jutott rá idő
    for (let d = sunday; d >= state.trackingStart; d = addDays(d, -1)) dayAreas(checkin(d)).forEach((k) => { if (!last[k]) last[k] = d; });
    for (const { k, label, kind, since } of areasList()) {
      const n = st.areas[k], t = st.targets[k] || 0;
      if (kind === "collect" || (kind === "routine" && !t)) continue;
      const start = since > state.trackingStart ? since : state.trackingStart;
      const days = daysBetween(last[k] || start, sunday);
      const idle = windowStart >= start && !(last[k] >= windowStart);
      if (kind === "open") { if (idle) look.push({ kind: "open", id: k, label, days, weeks: A.idleWeeks }); }
      else if (idle) look.push({ kind: "area", id: k, label, days, weeks: A.idleWeeks, goal: Number(goals[k]) || 0 });
      else if (n >= t) ok.push(`${label}: ${n} alkalom, a terv ${t}.`);
      else if (monday === state.firstWeek) continue; // csonka első hét: a teljes heti cél nem kérhető számon
      else if (grace && t - n === 1) ok.push(`${label}: ${n} alkalom, a terv ${t}; a vasárnap még hátravan.`);
      else look.push({ kind: "under", id: k, label, n, t, days });
    }
    // Kapcsolatok: irányonként az utolsó jelölt lépéstől számolva.
    for (const x of relationsKept()) {
      const days = daysBetween(relationLast(x.id) || relationStart(x), sunday);
      if (days >= A.relDays) look.push({ kind: "relation", id: x.id, label: x.label, days });
    }
    // Figyelmeztető napi állapotok együtt. Ha csak egyfajta fordult elő, rögtön annak a kérdése jön (branch).
    const warns = restsAll().filter((x) => x.role === "warn" && st.rest[x.k]);
    const warnDays = warns.reduce((sum, x) => sum + st.rest[x.k], 0), kinds = [...new Set(warns.map((x) => x.warnKind))];
    if (warnDays >= 3) look.push({ kind: "warn", n: warnDays, rests: warns.map((x) => x.k), branch: (kinds.length === 1 && kinds[0]) || null, days: 0 });
    // Energia: a kiértékelt és az előző hét is gyenge.
    if (weakEnergy(monday) && weakEnergy(addDays(monday, -7))) look.push({ kind: "energy", days: 0 });
    // Egészség: régóta (vagy még soha) nem foglalkoztál vele (days: null = soha).
    for (const h of state.health.items) {
      const days = h.lastAddressed ? daysBetween(h.lastAddressed, sunday) : null;
      if (days == null || days >= A.healthDays) look.push({ kind: "health", id: h.id, label: h.label, days, limit: A.healthDays });
    }
    // Telefonos listák: nyitott tételek, amikhez a hét végéig hetek óta nem nyúltál.
    const ref = Math.min(Date.now(), parseDay(addDays(sunday, 1)).getTime());
    for (const b of blocksList().filter((x) => x.watch)) {
      const list = [...items.values()].filter((i) => !i.error && !i.deleted && !i.later && i.block === b.k);
      const days = Math.floor((ref - Math.max(0, ...list.map((i) => i.updatedAt || 0))) / 86400000);
      if (list.some((i) => !i.done) && days >= A.idleWeeks * 7) look.push({ kind: "list", id: b.k, label: b.label, days, weeks: A.idleWeeks });
    }
    const age = (x) => x.days ?? 1e9;
    look.sort((a, b) => LOOK_LEVEL[a.kind] - LOOK_LEVEL[b.kind] || age(b) - age(a));
    return { look, ok };
  }
  // Az utolsó jelölt lépés egy kapcsolati irány felé: a napi kártyán (steps) és a régi napi bejegyzésnél a
  // nap, a heti bejegyzésnél a hét hétfője. A később felvett irány a felvétele napjától számít (since).
  const stepOn = (day, id) => (checkin(day).steps || []).includes(id);
  const relationLast = (id) => [state.relationships.weekly, state.relationships.daily]
    .flatMap((o) => Object.keys(o).filter((d) => o[d] && o[d][id]))
    .concat([...new Set([...Object.keys(state.checkins), ...phoneDays.keys()])].filter((d) => stepOn(d, id))).sort().pop() || null;
  const relationStart = (x) => x.since || state.relationships.startDate || state.trackingStart;

  const NUM_WORDS = ["", "egy", "két", "három", "négy", "öt", "hat", "hét", "nyolc"];
  const numWord = (n) => NUM_WORDS[n] || String(n);
  const withArticle = (name) => `${/^[^\p{L}\d]*[aáeéiíoóöőuúüű]/iu.test(name) ? "Az" : "A"} ${name}`;
  const WARN_ASK = { overload: "Mit engednél el vagy csökkentenél a jövő héten?", avoid: "Mi lenne egy 10 perces első lépés felé?" };
  // A név a mostani neveken jelenik meg; ha az elem már nincs meg, az akkori nevén.
  function lookText(it, answers = {}) {
    const from = { area: areasAll, open: areasAll, under: areasAll, list: blocksAll }[it.kind];
    const now = from ? from().find((x) => x.k === it.id) : it.kind === "relation" ? SETUP().relations.find((x) => x.id === it.id) : null;
    const name = (now && now.label) || it.label || "(név nélkül)";
    switch (it.kind) {
      case "area": return `${withArticle(name)} ${numWord(it.weeks)} hete nem kapott időt. Marad a heti ${it.goal} nap, vagy legyen most kevesebb?`;
      case "open": return `${withArticle(name)} ${numWord(it.weeks)} hete érintetlen. Van egy kis lépés felé, ami belefér a jövő hétbe?`;
      case "relation": return `${withArticle(name)} felé ${it.days} napja nem volt lépés. Van egy kis lépés, ami belefér a jövő hétbe?`;
      case "warn": {
        const branch = it.branch || answers.warn;
        return `${it.n} napon volt figyelmeztető állapot (${it.rests.map((k) => restOf(k).label).join(", ")}). ${WARN_ASK[branch] || "Túl sok volt, vagy kerültél valamit?"}`;
      }
      case "energy": return "Két hete alacsonyabb az energiád. Van, amit a jövő héten elengednél?";
      case "health": return it.days == null
        ? `${withArticle(`„${name}”`)} még nem került elő. Tegyük a jövő hétre?`
        : `${withArticle(`„${name}”`)} ${it.limit} napja nem került elő. Tegyük a jövő hétre?`;
      case "list": return `${withArticle(name)} lista ${numWord(it.weeks)} hete nem mozdult. Kell még minden tétele?`;
      case "under": return `${withArticle(name)} most ${it.n}/${it.t} lett. Ilyen volt a hét, vagy túl sok a cél?`;
    }
    return "";
  }
  // Kikapcsolt Egyensúly modulnál az egészség- és kapcsolat-jelzés nem látszik (a tárolt anyagban megmarad). A régi
  // formájú anyagban kész szövegek vannak, ott a mondat eleje árulja el.
  const lookShown = (r) => (moduleOn("balance") ? r.look : r.look.filter((x) => x.kind !== "relation" && x.kind !== "health"));
  const alertsShown = (r) => (moduleOn("balance") ? r.alerts : r.alerts.filter((a) => !/^(Egészség, „|Kapcsolatok: \d+ hete nem volt lépés)/.test(a)));
  // Gyors válasz csak két kérdésnél van: érintetlen terület, és a vegyes figyelmeztető állapot.
  const lookKey = (it) => (it.kind === "warn" ? "warn" : `${it.kind === "open" ? "open" : "area"}:${it.id}`);
  function lookOptions(it) {
    if (it.kind === "area") return [["keep", "Marad"], ...(it.goal >= 2 ? [["less", "Csökkentem"]] : []), ["pause", "Szüneteltetem"]];
    if (it.kind === "warn" && !it.branch) return [["overload", "Túl sok volt"], ["avoid", "Kerültem valamit"]];
    return [];
  }
  // Válasz (újra koppintva törlődik). A területnél a következő hét célját állítja, mindig a kiértékelt
  // hét eredeti céljához képest, így átkoppintható.
  function answerLook(week, key, v) {
    if (!isOpenReport(state.reports[week])) return render();
    if (key.startsWith("area:") && !wheelAreas().some((a) => a.k === key.slice(5))) return render(); // csak rutinnak van heti célja
    mutate((s) => {
      const r = s.reports[week], prev = r.answers[key], next = prev === v ? null : v;
      const changes = (a) => a === "less" || a === "pause";
      if (key.startsWith("area:") && (changes(prev) || changes(next))) {
        const id = key.slice(5), goal = Number(planFor(week).targets[id]) || 0;
        const t = next === "pause" ? 0 : next === "less" ? Math.max(0, goal - 1) : goal;
        plansFrom(s, addDays(week, 7)).forEach((p) => { p.targets = { ...p.targets, [id]: t }; });
      }
      r.answers = { ...r.answers };
      if (next) r.answers[key] = next; else delete r.answers[key];
    });
  }
  // ---------- heti zárólépés: a következő hét fókusza és egy ha–akkor ----------
  // A kiértékelés végén tölthető ki (amíg az nyitva van), és azonnal mentődik. Mindig a kiértékelt hét utáni
  // hétre szól; a visszajelzést (feedback) annak a hétnek a kiértékelése kérdezi meg.
  const FEEDBACK = [["worked", "bevált"], ["partly", "részben"], ["nocue", "nem jött elő a helyzet"], ["failed", "nem működött"]];
  const WARN_IF = { overload: "egyszerre túl sok minden jön össze", avoid: "azon kapom magam, hogy kerülök valamit" };
  // Kész mondatkezdetek a felirat (nem az azonosító) szerint, hogy átnevezett válasznál ne maradjon a régi mondat.
  const TOOK_IF = { "társasidő": "közbejön egy társas program", "fáradtság": "fáradtan érek haza", "túlóra": "túlóra után érek haza", "munka": "a munka tovább tart a tervezettnél", "egyéb": "közbejön valami" };
  const tookIf = (label) => (label ? TOOK_IF[label.toLowerCase()] || `közbejön ez: ${label}` : "");
  const closingFor = (monday) => state.closings[monday] || {};
  // A „Ha …” javaslata: a figyelmeztető állapot (a válasz, vagy ha egyértelmű, a fajtája), különben a hét
  // leggyakoribb „Mi vitte el?” oka (egyenlőnél a Személyre szabás sorrendje, az „egyéb” az utolsó). Saját
  // válasznál a felirat kerül a mondatba.
  function suggestIf(r) {
    const warn = r.look.find((x) => x.kind === "warn"), branch = warn && (warn.branch || r.answers.warn);
    if (WARN_IF[branch]) return WARN_IF[branch];
    let best = "", max = 0;
    for (const x of tooksAll().sort((a, b) => (a.k === "egyeb") - (b.k === "egyeb"))) {
      const n = r.took.filter((y) => y.reasons.includes(x.k)).length;
      if (n > max) { max = n; best = x.label; }
    }
    return tookIf(best);
  }
  // A kész mondat, vagy üres, ha ki van hagyva, vagy valamelyik fele hiányzik. A beírt „ha” és „akkor” nem duplázódik.
  function ifThenText(c) {
    if (c.skip) return "";
    const tidy = (x, lead) => String(x || "").replace(/\s+/g, " ").trim().replace(lead, "").replace(/[\s,.…]+$/, "");
    const a = tidy(c.ifText, /^[…. ]*ha\s+/i), b = tidy(c.thenText, /^[…., ]*akkor\s+/i);
    return a && b ? `Ha ${a}, akkor ${b}${/[!?]$/.test(b) ? "" : "."}` : "";
  }
  const focusArea = (monday) => { const id = closingFor(monday).focus; return (id && areasList().find((a) => a.k === id && a.kind !== "collect")) || null; };
  function setClosing(week, patch, rerender = true) {
    const r = state.reports[week];
    if (!isOpenReport(r)) return render(); // közben lezárult
    mutate((s) => {
      const next = addDays(week, 7), c = { ...(s.closings[next] || {}), ...patch };
      // Az „akkor” a látott „Ha …” javaslathoz íródik: onnantól a javaslat nem változhat meg alatta.
      if (patch.thenText && c.ifText == null) c.ifText = suggestIf(r);
      s.closings[next] = c;
    }, rerender);
    mirrorSched();
  }
  function setFeedback(week, v) {
    if (!isOpenReport(state.reports[week]) || !ifThenText(closingFor(week))) return render();
    mutate((s) => { const c = s.closings[week]; c.feedback = c.feedback === v ? null : v; });
  }
  function closeWeek(week) {
    if (!isOpenReport(state.reports[week])) return render();
    if (!confirm("Lezárod a hetet? Utána a válaszok és a következő hét fókusza meg ha–akkor terve már nem módosítható. A vasárnapi napi kártya később is bekerül a számokba.")) return;
    if (!isOpenReport(state.reports[week])) return render(); // közben elmúlhatott éjfél
    mutate((s) => { s.reports[week] = { ...buildReport(week, s.reports[week].answers), final: true, closedAt: Date.now(), closedBy: "user" }; });
  }
  // Utólag jelölt kiesett nap egy lezárt hétben: az újnál csak a számok és a célok frissülnek (a
  // jelzések és a válaszok nem), a réginél a régi szabályok szerint az egész.
  function refreshClosed(week) {
    const old = state.reports[week];
    if (!old || !old.final || !daysLoaded || !itemsLoaded) return;
    const base = reportBase(week);
    if (old.v !== 2) { state.reports[week] = { final: true, ...base, ...legacyAlerts(week, base) }; return; }
    Object.assign(old, dayNumbers(week), { offDays: base.offDays, targets: base.targets });
  }
  // A 2026-12-21 előtti heti anyagok jelzései, a régi szabályokkal (csak refreshClosed használja).
  function legacyAlerts(monday, st) {
    const sunday = addDays(monday, 6), A = { relWeeks: 2, ...alertLimits() }, energyPrev = mean(energyBefore(monday, 3));
    const alerts = [], ok = [], span = A.idleWeeks * 7;
    const idleWindow = Array.from({ length: span }, (_, i) => addDays(sunday, -i));
    const idleKnown = idleWindow.every((d) => d >= state.trackingStart);
    for (const a of areasList()) { // ami azon a héten célos volt, az ma is annak számít, bármi lett azóta a fajtája
      const k = a.k, n = st.areas[k], t = st.targets[k] || 0;
      if (!t) continue;
      if (idleKnown && idleWindow.every((d) => !dayAreas(checkin(d)).has(k))) alerts.push(`${a.label}: ${A.idleWeeks} hete nem jutott rá idő.`);
      else if (n < t) alerts.push(`${a.label}: ${n} alkalom, a terv ${t}.`);
      else ok.push(`${a.label}: ${n} alkalom, a terv ${t}.`);
    }
    for (const h of state.health.items) {
      if (!h.lastAddressed) alerts.push(`Egészség, „${h.label}”: még nincs jelölve, hogy foglalkoztál vele.`);
      else if (daysBetween(h.lastAddressed, sunday) >= A.healthDays) alerts.push(`Egészség, „${h.label}”: ${daysBetween(h.lastAddressed, sunday)} napja nem foglalkoztál vele.`);
    }
    for (const b of blocksList().filter((x) => x.watch)) {
      const list = [...items.values()].filter((i) => !i.error && !i.deleted && !i.later && i.block === b.k);
      const open = list.filter((i) => !i.done).length, last = Math.max(0, ...list.map((i) => i.updatedAt || 0));
      if (open && Date.now() - last >= span * 86400000) alerts.push(`${b.label} lista: ${open} nyitott tétel, ${A.idleWeeks} hete egyikhez sem nyúltál.`);
    }
    const rels = relationsKept(), relSpan = A.relWeeks * 7, lastStep = rels.map((x) => relationLast(x.id)).filter(Boolean).sort().pop();
    if (rels.length && daysBetween(state.relationships.startDate || state.trackingStart, sunday) >= relSpan && (!lastStep || daysBetween(lastStep, sunday) >= relSpan))
      alerts.push(`Kapcsolatok: ${A.relWeeks} hete nem volt lépés ${withArticle(rels.map((x) => x.label.toLowerCase()).join(" vagy ")).replace(/^A/, "a")} felé.`);
    if (st.energyAvg != null && energyPrev != null && energyPrev - st.energyAvg >= 0.5)
      alerts.push(`Energia: csökken (az előző hetek átlaga ${round1(energyPrev)}, most ${round1(st.energyAvg)}).`);
    restsList().filter((x) => x.role === "warn").forEach((x) => {
      const n = st.rest[x.k] || 0;
      if (n >= 3) alerts.push(`Napi állapot: ${n} napon „${x.label.toLowerCase()}”.`);
    });
    return { energyPrev, alerts, ok };
  }

  // ---------- negyedéves felülvizsgálat ----------
  // A naptári negyedév első vasárnapján nyílik, az azzal záruló 13 teljes hétről szól, és addig
  // elérhető, amíg el nem készül (vagy a következő el nem jön). A döntések csak a végén, egyszerre
  // lépnek életbe; addig átkoppinthatók. Az új heti célok a következő hétfőtől élnek.
  const FIRST_QUARTER = "2027-01-03", QUARTER_WEEKS = 13, QUARTER_MIN_DAYS = 28;
  const QUARTER_TASK = { key: "negyedeves", text: "Negyedéves felülvizsgálat", hour: 8 };
  function quarterSundays() {
    const y = new Date().getFullYear();
    return [y - 1, y, y + 1].flatMap((yy) => [0, 3, 6, 9].map((m) => ymd(new Date(yy, m, 1 + ((7 - new Date(yy, m, 1).getDay()) % 7)))))
      // Akinek még nincs négy hét adata, annak nincs mit felülvizsgálni.
      .filter((d) => d >= FIRST_QUARTER && daysBetween(state.trackingStart, d) + 1 >= QUARTER_MIN_DAYS);
  }
  const quarterDone = (sunday) => !!(state.quarters[sunday] && state.quarters[sunday].doneAt);
  // Az esedékes, még el nem készült felülvizsgálat vasárnapja, vagy null.
  function quarterDue() {
    const last = quarterSundays().filter((d) => d <= todayStr()).pop();
    return last && !quarterDone(last) ? last : null;
  }
  // A telefonos teendő: az esedékes (a telefon 3 napig pótolja), különben a következő.
  function quarterTask() {
    const today = todayStr(), due = quarterDue();
    const date = due && daysBetween(due, today) <= 3 ? due : quarterSundays().find((d) => d > today);
    const blocks = blocksList(), plan = state.autoItems.find((a) => String(a.text || "").trim().toLowerCase() === "heti tervezés");
    const block = plan && blocks.some((b) => b.k === plan.block) ? plan.block : (blocks[0] || {}).k;
    return date && block ? { ...QUARTER_TASK, block, date } : null;
  }
  const quarterRange = (sunday) => `${fmtShort(addDays(sunday, 1 - QUARTER_WEEKS * 7))} – ${fmtShort(sunday)}`;
  const nextGoal = (id) => Number(planFor(addDays(weekKey(), 7)).targets[id]) || 0;
  function quarterRows(sunday) {
    const start = addDays(sunday, 1 - QUARTER_WEEKS * 7);
    const weeks = Array.from({ length: QUARTER_WEEKS }, (_, i) => addDays(start, 7 * i)).filter((w) => addDays(w, 6) >= state.trackingStart)
      .map((w) => {
        const days = weekDays(w), before = w === state.firstWeek ? days.filter((d) => d < state.trackingStart && !state.offDays[d]).length : 0; // csonka első hét: arányosan
        return { w, days, areas: statsFor(days).areas, goals: scaleTargets(planFor(w).targets, offIn(days).length + before) };
      });
    const sum = (f) => weeks.reduce((t, x) => t + (Number(f(x)) || 0), 0);
    const first = {}; // „csak gyűjt” terület → az első nap, amikor jelölve volt
    for (let d = state.trackingStart; d <= sunday; d = addDays(d, 1)) dayAreas(checkin(d)).forEach((k) => { if (!first[k]) first[k] = d; });
    const areas = areasList().map((a) => ({ key: `area:${a.k}`, id: a.k, kind: a.kind === "routine" ? "area" : a.kind, label: a.label, c: a.c, why: a.why,
      n: sum((x) => x.areas[a.k]), plan: a.kind === "routine" ? sum((x) => x.goals[a.k]) : 0, goal: a.kind === "open" ? null : nextGoal(a.k), first: a.collect && first[a.k] > start ? first[a.k] : null }));
    const { weekly, daily } = state.relationships;
    const rels = relationsList().map((r) => ({ key: `relation:${r.id}`, id: r.id, kind: "relation", label: r.label, c: "purple", why: "",
      n: sum((x) => (weekly[x.w] && weekly[x.w][r.id]) || x.days.some((d) => (daily[d] && daily[d][r.id]) || stepOn(d, r.id)) ? 1 : 0) }));
    return { weeks: weeks.length, rows: [...areas, ...rels] };
  }
  const QUARTER_CHOICES = {
    area: [["keep", "Megtartom"], ["change", "Módosítom"], ["drop", "Elengedem"]],
    open: [["keep", "Megtartom"], ["drop", "Elengedem"]],
    collect: [["regular", "Rendes terület lesz"], ["keep", "Tovább gyűjt"], ["drop", "Elengedem"]],
    relation: [["keep", "Megtartom"], ["drop", "Elengedem"]],
  };
  const clampGoal = (v) => Math.max(1, Math.min(7, Math.round(Number(v) || 1)));
  const quarterDecision = (sunday, key) => ((state.quarters[sunday] || {}).decisions || {})[key] || {};
  // Egy sor érvényes döntése: ha a terület fajtája közben megváltozott, a már nem választható döntés nem számít.
  const rowDecision = (sunday, row) => { const d = quarterDecision(sunday, row.key); return QUARTER_CHOICES[row.kind].some(([v]) => v === d.choice) ? d : {}; };
  function setDecision(sunday, key, patch, rerender = true) {
    if (quarterDue() !== sunday) return render();
    mutate((s) => {
      const q = s.quarters[sunday] || (s.quarters[sunday] = { doneAt: null, decisions: {} });
      q.decisions = { ...q.decisions, [key]: { ...q.decisions[key], ...patch } };
    }, rerender);
  }
  function chooseQuarter(sunday, key, choice) {
    const row = quarterRows(sunday).rows.find((x) => x.key === key), cur = quarterDecision(sunday, key);
    if (!row) return render();
    const needsGoal = choice === "change" || choice === "regular";
    setDecision(sunday, key, { choice, goal: needsGoal ? cur.goal || clampGoal(row.goal) : null });
  }
  function finishQuarter(sunday) {
    if (quarterDue() !== sunday) return render();
    const list = quarterRows(sunday).rows.map((r) => ({ ...r, ...rowDecision(sunday, r), goalBefore: r.goal }));
    if (list.some((r) => !r.choice)) return flash("Van még sor döntés nélkül.");
    const measured = list.filter((r) => (r.kind === "area" && r.choice !== "drop") || r.choice === "regular").length;
    if (!measured) return flash("Legalább egy heti céllal mért terület kell.", 4000);
    if (measured > SETUP_MAX.wheel) return flash(`Heti céllal legfeljebb ${SETUP_MAX.wheel} terület lehet.`, 4000);
    const newGoals = list.filter((r) => r.choice === "change" || r.choice === "regular"), dropped = list.filter((r) => r.choice === "drop");
    const what = [newGoals.length && `Jövő hétfőtől: ${newGoals.map((r) => `${r.label} heti ${r.goal} nap`).join(", ")}.`,
      dropped.length && `Elengeded: ${dropped.map((r) => r.label).join(", ")} (az Ötletek közé kerül, a régi adat megmarad).`].filter(Boolean).join("\n");
    if (!confirm(`Lezárod a negyedéves felülvizsgálatot?\n${what || "Minden marad, ahogy volt."}`)) return;
    mutate((s) => {
      const today = todayStr();
      newGoals.forEach((r) => {
        plansFrom(s, addDays(weekKey(), 7)).forEach((p) => { p.targets = { ...p.targets, [r.id]: r.goal }; });
        if (r.choice === "regular") delete s.setup.areas.find((x) => x.id === r.id).collect;
      });
      dropped.forEach((r) => {
        s.setup[r.kind === "relation" ? "relations" : "areas"].find((x) => x.id === r.id).hidden = true;
        s.ideas.unshift({ id: newId(), text: `${r.label} (${r.kind === "relation" ? "kapcsolati irány" : "terület"}, negyedéves felülvizsgálat)`, date: today, status: "elengedve", history: [{ status: "elengedve", date: today }] });
      });
      s.quarters[sunday] = { doneAt: Date.now(), decisions: Object.fromEntries(list.map((r) => [r.key, { choice: r.choice, goal: r.goal ?? null, goalBefore: r.goalBefore ?? null, label: r.label, n: r.n, plan: r.plan ?? null }])) };
    });
    mirrorSched();
    flash("Kész a negyedéves felülvizsgálat.", 4000);
  }
  function quarterHtml() {
    const sunday = quarterDue();
    if (!sunday) return "";
    const title = `Negyedéves felülvizsgálat · ${quarterRange(sunday)}`;
    if (IS_PHONE) return `<div class="card no-print">${eyebrow(title, "blue")}<p class="small" style="margin:0">Ezt a gépen, a Kiértékelő Heti fülén tudod elvégezni.</p></div>`;
    const { weeks, rows } = quarterRows(sunday), left = rows.filter((r) => !rowDecision(sunday, r).choice).length;
    const goals = [["Nagy cél", state.bigGoal, state.bigGoalWhy], ["Köztes cél", state.mediumGoal, state.mediumGoalWhy]].filter(([, g, w]) => moduleOn("identity") && (g || w))
      .map(([l, g, w]) => `<div class="qr-goal"><div class="kicker">${l}</div>${g ? `<div>${esc(g)}</div>` : ""}${w ? `<div class="small">Miért: ${esc(w)}</div>` : ""}</div>`).join("");
    const body = rows.map((r) => {
      const d = rowDecision(sunday, r), needsGoal = d.choice === "change" || d.choice === "regular";
      const amount = r.kind === "relation" ? `${r.n} hétben volt lépés a ${weeks} hétből`
        : r.kind === "collect" ? `${r.n} nap${r.first ? ` (${fmtShort(r.first)} óta)` : ""} · csak gyűjt`
        : r.kind === "open" ? `${r.n} nap · nyitva tartott`
        : `${r.n} nap${r.plan ? `, a célok összege ${r.plan}` : ""} · ${r.goal ? `most heti ${r.goal}` : "most szünetel"}`;
      const w = r.plan ? Math.min(100, (r.n / r.plan) * 100) : 0;
      return `<div class="qr-row"><div class="between"><b>${esc(r.label || "(név nélkül)")}</b><span class="small font-data">${amount}</span></div>
        ${r.plan ? `<div class="r-bar qr-bar"><i style="width:${w}%;background:var(--c-${r.c})"></i></div>` : ""}
        ${r.why ? `<div class="small">Miért: ${esc(r.why)}</div>` : ""}
        <div class="opts">${QUARTER_CHOICES[r.kind].map(([v, l]) => `<button class="opt${d.choice === v ? " on" : ""}" data-act="quarter" data-w="${sunday}" data-id="${esc(r.key)}" data-v="${v}" aria-pressed="${d.choice === v}">${l}</button>`).join("")}
          ${needsGoal ? `<label class="set-target"><input type="number" min="1" max="7" class="field-input font-data" data-quarter-goal="${sunday}|${esc(r.key)}" value="${d.goal}" aria-label="Új heti cél (nap)"><span>nap / hét, jövő hétfőtől</span></label>` : ""}</div></div>`;
    }).join("");
    return `<details class="card no-print plan-ed quarter"${quarterOpen ? " open" : ""}><summary>${eyebrow(title, "blue")}<div class="plan-next small">${left ? `${left} sor vár döntésre` : "Minden sorról döntöttél, már csak le kell zárni"}</div></summary>
      <p class="desc">Az elmúlt ${weeks} hét, soronként egy döntéssel. Nem kell egyszerre megcsinálni: a válaszaid megmaradnak, és semmi nem változik, amíg le nem zárod.</p>
      ${goals}${body}
      <div class="r-close between"><span class="small">Az elengedett dolgok az Ötletek közé kerülnek, és a Személyre szabás fülön visszaállíthatók.</span>
        <button class="btn btn-dark" data-act="quarterDone" data-w="${sunday}"${left ? " disabled" : ""}>Felülvizsgálat lezárása</button></div></details>`;
  }

  function derived() {
    const rel = state.relationships;
    const today = todayStr();
    const relWeek = Object.fromEntries(relationsList().map((x) => [x.id, !!(rel.weekly[weekKey()] || {})[x.id] || weekDays(weekKey()).some((d) => stepOn(d, x.id))]));
    const watched = blocksList().filter((b) => b.watch).map((b) => ({ ...b, sum: todoSummary(b.k) }));
    // A kerék: az elmúlt 7 nap a mai terv céljaihoz képest.
    const last7 = Array.from({ length: 7 }, (_, i) => addDays(today, i - 6));
    const week7 = statsFor(last7), off7 = offIn(last7).length;
    const mgs = state.mediumGoalStatus;
    const mgDays = mgs.achieved ? daysSince(mgs.achievedDate) : null;
    const goals = planFor(today).targets;
    return { relWeek, watched, mgs, mgDays,
      week7, off7, goals, targets: scaleTargets(goals, off7), focus: (focusArea(weekKey()) || {}).k || null,
      restToday: checkin(today).rest,
      totalIncome: incomeSum(state.income) };
  }

  // ---------- nézetek ----------
  const eyebrow = (text, c = "green") => `<div class="eyebrow" style="color:var(--c-${c})"><span class="rule" style="background:var(--c-${c})"></span>${text}</div>`;
  const card = (inner, accent, extra = "") => `<div class="card" ${extra}>${accent ? `<div class="accent-bar" style="background:var(--c-${accent})"></div>` : ""}${inner}</div>`;
  const addRow = (list, placeholder, c) => `<div class="add-row"><input class="field-input" data-add-input="${list}" placeholder="${esc(placeholder)}"><button class="btn" style="background:var(--c-${c});color:#fff" data-act="add" data-list="${list}" aria-label="Hozzáadás">${icon("plus", "icon icon-sm")}</button></div>`;

  // A nyitva tartott területek nem szeletek, csak egy jelzés a kerék alatt (ugyanaz a 7 nap, mint a keréken).
  function openSignalsHtml(D) {
    const list = openAreas();
    return list.length ? `<div class="open-sig"><span class="small">Nyitva tartva:</span>${list.map((a) => { const n = D.week7.areas[a.k] || 0;
      return `<span class="${[n && "on", D.focus === a.k && "focus"].filter(Boolean).join(" ")}" style="--c:var(--c-${a.c})"><i></i>${esc(a.label || "(név nélkül)")}: ${n ? "volt a héten" : "nem volt"}${D.focus === a.k ? " · fókusz" : ""}</span>`; }).join("")}</div>` : "";
  }
  // A két kerék közös mérete (cx, cy, a belső kör sugara) és egy szelet alakja. A data-w-ből nő ki a szelet, ha
  // középre kattintanak (spinWheel): „belső sugár|külső sugár|kezdőszög|végszög|a teljes szelet külső sugara”.
  const WHEEL = { cx: 400, cy: 300, innerR: 58 };
  function wedgePath(r0, r, a1, a2) {
    const pt = (q, a) => { const rad = (a * Math.PI) / 180; return `${WHEEL.cx + q * Math.cos(rad)} ${WHEEL.cy + q * Math.sin(rad)}`; };
    const big = a2 - a1 > 180 ? 1 : 0; // egyetlen szeletnél a nagy ív kell
    return `M ${pt(r0, a1)} L ${pt(r, a1)} A ${r} ${r} 0 ${big} 1 ${pt(r, a2)} L ${pt(r0, a2)} A ${r0} ${r0} 0 ${big} 0 ${pt(r0, a1)} Z`;
  }
  const slice = (r0, r, a1, a2, full, attrs) => `<path d="${wedgePath(r0, r, a1, a2)}" data-w="${[r0, r, a1, a2, full].join("|")}" ${attrs}/>`;
  const wheelHub = (which, inner) => `<g class="hub" data-act="spin" data-v="${which}" role="button" tabindex="0" aria-label="A kerék frissítése"><circle cx="${WHEEL.cx}" cy="${WHEEL.cy}" r="${WHEEL.innerR - 6}" fill="var(--ink)"/>${inner}</g>`;
  // Középre kattintva: friss adatok, a középső kör kicsiből kinő és fordul egyet, a szeletek a helyükön nőnek
  // ki nulláról. Csak kattintásra indul, a fül megnyitásakor soha.
  function spinWheel(which, byKey) {
    render();
    const svg = document.querySelector(`.wheel[data-wheel="${which}"]`), hub = svg && svg.querySelector(".hub");
    if (!hub) return;
    if (byKey) hub.focus();
    if (reduceMotion()) return;
    const parts = [...svg.querySelectorAll("[data-w]")].map((el) => ({ el, d: el.getAttribute("d"), w: el.dataset.w.split("|").map(Number) }));
    const { cx, cy, innerR } = WHEEL, DUR = 900, out = (p) => 1 - Math.pow(1 - p, 3), t0 = performance.now();
    let done = false;
    const finish = () => { done = true; hub.removeAttribute("transform"); parts.forEach((x) => x.el.setAttribute("d", x.d)); };
    setTimeout(finish, DUR + 150); // ha a böngésző közben nem rajzol (pl. háttérben van), akkor is a végleges kerék maradjon
    const frame = (now) => {
      if (done || !svg.isConnected) return; // közben újrarajzolódott: az új kerék már a végleges
      const p = Math.min(1, Math.max(0, (now - t0) / DUR)), e = out(p);
      if (p === 1) return finish();
      hub.setAttribute("transform", `translate(${cx} ${cy}) rotate(${360 * e}) scale(${0.25 + 0.75 * e}) translate(${-cx} ${-cy})`);
      parts.forEach(({ el, w: [r0, r, a1, a2, full] }) => {
        const cur = Math.min(r, innerR + (full - innerR) * e);
        el.setAttribute("d", cur > r0 + 0.5 ? wedgePath(r0, cur, a1, a2) : "");
      });
      requestAnimationFrame(frame);
    };
    frame(t0);
  }
  // Minél nagyobb a szelet, annál többet kapott a terület az elmúlt 7 napban. A szaggatott kör a
  // heti terv (100%); ami azon túllóg, az halvány „bónusz” sáv (legfeljebb 150%).
  function wheelSvg(D) {
    const list = wheelAreas();
    const { cx, cy, innerR } = WHEEL, targetR = 150, gap = 5, step = 360 / Math.max(1, list.length);
    const rFor = (ratio) => innerR + (targetR - innerR) * Math.min(ratio, 1.5);
    const maxR = rFor(1.5);
    const pt = (r, a) => { const rad = (a * Math.PI) / 180; return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) }; };
    let s = `<svg class="wheel" data-wheel="life" viewBox="0 0 800 600" role="img" aria-label="Élet-kerék: az elmúlt 7 nap a heti tervhez képest">`;
    s += `<circle cx="${cx}" cy="${cy}" r="${rFor(0.5)}" fill="none" stroke="var(--border)"/>`;
    s += `<circle cx="${cx}" cy="${cy}" r="${maxR}" fill="none" stroke="var(--border)"/>`;
    list.forEach((d, i) => {
      const k = d.k, n = D.week7.areas[k] || 0, t = D.targets[k] || 0;
      const ratio = t ? n / t : n ? 1 + 0.25 * n : 0;
      const a = -90 + i * step, a1 = a - step / 2 + gap / 2, a2 = a + step / 2 - gap / 2;
      const r = rFor(ratio), ip = pt(innerR + 24, a), lp = pt(maxR + 30, a);
      const cos = Math.cos((a * Math.PI) / 180);
      const anchor = Math.abs(cos) < 0.2 ? "middle" : cos > 0 ? "start" : "end";
      const ly = lp.y + (Math.abs(cos) < 0.2 ? (lp.y < cy ? -14 : 6) : -6);
      const paused = !Number(D.goals[k]); // 0 heti cél: szünetel, nincs szelete
      const focus = D.focus === k; // a hét fókusza: erősebb keret és felirat
      s += `<g class="wedge${focus ? " focus" : ""}" data-act="go" data-v="log">
        ${paused ? "" : `<path d="${wedgePath(innerR, targetR, a1, a2)}" fill="none" stroke="var(--c-${d.c})" stroke-opacity="${focus ? 1 : .35}"${focus ? ' stroke-width="3"' : ' stroke-dasharray="3 4"'}/>`}
        ${n && !paused ? slice(innerR, Math.min(r, targetR), a1, a2, r, `fill="var(--c-${d.c}-tint)" stroke="var(--c-${d.c})" stroke-width="1.8"`) : ""}
        ${r > targetR && !paused ? slice(targetR, r, a1, a2, r, `class="bonus" fill="var(--c-${d.c}-tint)" stroke="var(--c-${d.c})"`) : ""}
        <circle cx="${ip.x}" cy="${ip.y}" r="16" fill="var(--c-${d.c}-tint)"/>
        <svg x="${ip.x - 8}" y="${ip.y - 8}" width="16" height="16" viewBox="0 0 24 24" class="icon" style="color:var(--c-${d.c})">${ICONS[d.icon]}</svg>
        <text x="${lp.x}" y="${ly}" text-anchor="${anchor}" class="wl">${esc(d.label)}</text>
        <text x="${lp.x}" y="${ly + 21}" text-anchor="${anchor}" class="ws font-data" style="fill:var(--c-${d.c})">${paused ? "szünetel" : `${n} / ${t}`}${focus ? " · fókusz" : ""}</text>
      </g>`;
    });
    s += `<circle cx="${cx}" cy="${cy}" r="${targetR}" fill="none" stroke="var(--ink)" stroke-opacity=".55" stroke-width="1.4" stroke-dasharray="6 5" pointer-events="none"/>
      ${wheelHub("life", `<text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="17" fill="var(--bg)" font-style="italic" class="font-display">7 nap</text>
      <text x="${cx}" y="${cy + 15}" text-anchor="middle" font-size="10" fill="var(--faint)" class="font-data">${addDays(todayStr(), -6).slice(5).replace("-", ".")}–${todayStr().slice(5).replace("-", ".")}</text>`)}</svg>`;
    return s;
  }

  // Teendő-kerék (Jegyzet fül): a telefonos blokkok terhelése. Itt fordított a logika:
  // minél kisebb a szelet, annál jobb (a régi Híd képlete: nyitott tételek száma szerint 1–5,
  // +1, ha van nyitott tétel, de egy hete egyikhez sem nyúltál). Megjelenítve három fokozat (2026-12-22):
  // rendben (1–2) / figyelj (3) / sok (4–5); mellette zárójelben a darabszám.
  function loadScore(s) {
    const n = s.open.length;
    const v = (n === 0 ? 1 : n <= 2 ? 2 : n <= 4 ? 3 : n <= 7 ? 4 : 5) + (n > 0 && s.editedThisWeek === 0 ? 1 : 0);
    return Math.min(5, v);
  }
  const LOAD_LEVELS = [null, "rendben", "figyelj", "sok"];
  const loadLevel = (score) => (score <= 2 ? 1 : score === 3 ? 2 : 3);
  const loadText = (sum) => ({ level: LOAD_LEVELS[loadLevel(loadScore(sum))], n: `(${sum.open.length} db)` });
  function loadWheelSvg() {
    const blocks = blocksList();
    const { cx, cy, innerR } = WHEEL, maxR = 196, gap = 5, step = 360 / Math.max(1, blocks.length);
    const rFor = (level) => innerR + (maxR - innerR) * (level / 3);
    const pt = (r, a) => { const rad = (a * Math.PI) / 180; return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) }; };
    const mark = (b, x, y, size) => `<svg x="${x - size / 2}" y="${y - size / 2}" width="${size}" height="${size}" viewBox="0 0 24 24" class="icon" style="color:var(--c-${b.c})">${ICONS[b.icon]}</svg>`;
    let s = `<svg class="wheel" data-wheel="load" viewBox="0 0 800 600" role="img" aria-label="Teendő-kerék: minél kisebb a szelet, annál kevesebb a nyitott feladat">`;
    [1, 2, 3].forEach((l) => { s += `<circle cx="${cx}" cy="${cy}" r="${rFor(l)}" fill="none" stroke="var(--border)"/>`; });
    blocks.forEach((b, i) => {
      const sum = todoSummary(b.k), t = loadText(sum);
      const a = -90 + step / 2 + i * step, r = rFor(loadLevel(loadScore(sum))), lp = pt(maxR + 30, a), ip = pt(innerR + 24, a);
      const cos = Math.cos((a * Math.PI) / 180);
      const anchor = Math.abs(cos) < 0.2 ? "middle" : cos > 0 ? "start" : "end";
      const ly = lp.y + (Math.abs(cos) < 0.2 ? (lp.y < cy ? -14 : 6) : -6);
      // Az ikon a név mellett (a középre zárt névnél fölötte) és a szeletben is ott van: ez köti össze a kettőt.
      const side = anchor === "start" ? 1 : anchor === "end" ? -1 : 0, tx = lp.x + side * 26;
      s += `<g class="wedge" data-act="toBlock" data-v="${b.k}">${sum.open.length && !sum.editedThisWeek ? "<title>Egy hete egyikhez sem nyúltál.</title>" : ""}
        ${slice(innerR, r, a - step / 2 + gap / 2, a + step / 2 - gap / 2, r, `fill="var(--c-${b.c}-tint)" stroke="var(--c-${b.c})" stroke-width="1.8"`)}
        <circle cx="${ip.x}" cy="${ip.y}" r="16" fill="var(--c-${b.c}-tint)"/>
        ${mark(b, ip.x, ip.y, 18)}${side ? mark(b, lp.x + side * 9, ly - 6, 20) : mark(b, lp.x, ly - 26, 20)}
        <text x="${tx}" y="${ly}" text-anchor="${anchor}" class="wl" style="fill:var(--c-${b.c})">${esc(b.label)}</text>
        <text x="${tx}" y="${ly + 21}" text-anchor="${anchor}" class="ws lt"><tspan${t.level === "sok" ? ' font-weight="700"' : ""}>${t.level}</tspan> ${t.n}</text>
      </g>`;
    });
    s += `${wheelHub("load", `<text x="${cx}" y="${cy + 6}" text-anchor="middle" font-size="17" fill="var(--bg)" font-style="italic" class="font-display">Teendők</text>`)}</svg>`;
    return s;
  }

  function restDisplay(k) {
    if (!k) return `<div class="empty">Még nincs mai bejegyzés — a Napi napló fülön tudod jelölni.</div>`;
    const r = restOf(k);
    return `<div class="rest-display" style="--c:var(--c-${r.c});--t:var(--c-${r.c}-tint);--x:var(--c-${r.c}-text)">${icon(r.icon)} ${esc(r.label)}</div>`;
  }

  // ---------- vásárlási lista ----------
  // Két tárolási mód: régen a hidstate-ben (state.wishlist, csak a laptop látta), a „telefonra
  // kapcsolás” után a users/{uid}/shop/{id} dokumentumokban, a külön lista-kulccsal titkosítva,
  // hogy a párosított telefon is olvashassa és pipálhassa. A kész tételek mindig a lista alján.
  const shopOn = () => shopState === "on";
  function wishList() {
    if (!shopOn()) return [...state.wishlist.filter((w) => !w.done), ...state.wishlist.filter((w) => w.done)];
    const live = [...shopItems.values()].filter((w) => !w.deleted);
    return [
      ...live.filter((w) => !w.done).sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
      ...live.filter((w) => w.done).sort((a, b) => (a.doneAt || 0) - (b.doneAt || 0)),
    ];
  }
  const SHOP_FIELDS = ["text", "price", "done", "doneAt", "order", "deleted"];
  async function shopPut(w) {
    const now = Date.now();
    const rec = { ...w, updatedAt: now };
    shopItems.set(w.id, rec);
    if (DEMO) return;
    try {
      const body = Object.fromEntries(SHOP_FIELDS.map((f) => [f, rec[f] ?? null]));
      const blob = await HidCrypto.sealObj(listKey, body);
      await userRef().collection("shop").doc(w.id).set({ updatedAt: now, blob });
    } catch { flash("A vásárlási lista mentése nem sikerült — próbáld újra.", 4000); }
  }
  const shopTimers = {};
  function shopPutLater(w) { // gépelés közben: helyben azonnal, a felhőbe kis késéssel
    shopItems.set(w.id, w);
    clearTimeout(shopTimers[w.id]);
    shopTimers[w.id] = setTimeout(() => { delete shopTimers[w.id]; shopPut(shopItems.get(w.id)); }, 600);
  }
  const Wish = {
    add(text) {
      if (!shopOn()) return mutate((s) => { s.wishlist.push({ id: newId(), text, done: false }); });
      const max = Math.max(-1, ...wishList().filter((w) => !w.done).map((w) => w.order ?? 0));
      shopPut({ id: newId(), text, price: null, done: false, doneAt: null, order: max + 1, deleted: false }).then(render);
      render();
    },
    toggle(id) {
      if (!shopOn()) return mutate((s) => { const w = s.wishlist.find((x) => x.id === id); w.done = !w.done; w.doneAt = w.done ? todayStr() : null; });
      const w = shopItems.get(id); if (!w) return;
      shopPut({ ...w, done: !w.done, doneAt: w.done ? null : Date.now() }); render();
    },
    remove(id) {
      if (!shopOn()) return mutate((s) => { s.wishlist = s.wishlist.filter((x) => x.id !== id); });
      const w = shopItems.get(id); if (!w) return;
      shopPut({ ...w, deleted: true }); render(); // törlésjelölő, hogy a telefonról is eltűnjön
    },
    edit(id, patch) {
      if (!shopOn()) return mutate((s) => { const w = s.wishlist.find((x) => x.id === id); if (w) Object.assign(w, patch); }, false);
      const w = shopItems.get(id); if (w) shopPutLater({ ...w, ...patch });
    },
    reorder(ids) { // ids: a nyitott tételek új sorrendje
      if (!shopOn()) return mutate((s) => { const byId = new Map(s.wishlist.map((w) => [w.id, w])); s.wishlist = [...ids.map((i) => byId.get(i)), ...s.wishlist.filter((w) => w.done)].filter(Boolean); });
      ids.forEach((id, i) => { const w = shopItems.get(id); if (w && w.order !== i) shopPut({ ...w, order: i }); });
      render();
    },
  };

  // A lista-kulcs betöltése (ha már be van kapcsolva), majd a tételek élő figyelése.
  async function loadShop(key) {
    try {
      const snap = await userRef().collection("meta").doc("listkey").get();
      if (key !== privateKey) return;
      if (!snap.exists) { shopState = "none"; if (state) render(); return; }
      const { code } = await HidCrypto.decryptItem(key, snap.data().wrapped);
      listKey = await HidCrypto.importListKey(HidCrypto.listBytes(code));
      shopCode = code;
      subscribeShop(key);
      mirrorSched();
      mirrorDays(); // az utolsó 14 nap laptopos kártyái a telefonnak
    } catch { if (key === privateKey) { shopState = "error"; if (state) render(); } }
  }
  function subscribeShop(key) {
    unsubShop = userRef().collection("shop").onSnapshot(async (snap) => {
      if (key !== privateKey) return;
      await Promise.all(snap.docChanges().map(async (ch) => {
        const id = ch.doc.id;
        if (ch.type === "removed") return shopItems.delete(id);
        const d = ch.doc.data();
        if (shopTimers[id]) return; // épp gépelsz benne: a helyi változat a frissebb
        try { shopItems.set(id, { id, ...(await HidCrypto.openObj(listKey, d.blob)), updatedAt: d.updatedAt }); } catch { /* sérült tétel: kihagyjuk */ }
      }));
      if (key !== privateKey) return;
      shopState = "on";
      if (state && (tab === "paths" || tab === "settings") && !isTyping()) render();
    }, () => { shopState = "error"; if (state) render(); });
  }
  // Bekapcsolás: új lista-kulcs, a meglévő tételek átköltöztetése, párosító kód a telefonhoz.
  async function setupShop() {
    if (!confirm("A vásárlási lista átkerül egy külön lista-kulccsal titkosított helyre, amit a párosított telefon is olvashat és pipálhat. A többi adatod továbbra is csak a fő kulccsal nyitható. Folytatod?")) return;
    try {
      if (!DEMO) {
        const exists = await userRef().collection("meta").doc("listkey").get();
        if (exists.exists) { flash("Már be van kapcsolva (egy másik eszközön). Betöltöm.", 4000); return loadShop(privateKey); }
      }
      const bytes = HidCrypto.newListKey(), code = HidCrypto.listCode(bytes);
      listKey = await HidCrypto.importListKey(bytes);
      if (!DEMO) {
        const wrapped = await HidCrypto.encryptItem(publicKey, { code });
        const check = await HidCrypto.sealObj(listKey, { ok: "hid-vasarlas" });
        await userRef().collection("meta").doc("listkey").set({ createdAt: Date.now(), wrapped, check });
      }
      shopCode = code;
      const old = wishList(); // nyitottak, majd a kész tételek
      const base = Date.now() - old.length;
      await Promise.all(old.map((w, i) => shopPut({ id: w.id, text: w.text, price: w.price ?? null, done: !!w.done, doneAt: w.done ? base + i : null, order: i, deleted: false })));
      shopState = "on"; showCode = true;
      mutate((s) => { s.wishlistMovedAt = Date.now(); }); // a régi lista tartalékként megmarad a hidstate-ben
      if (!DEMO) subscribeShop(privateKey);
      mirrorSched();
      flash("Kész. Most párosítsd a telefont a lenti kóddal.", 5000);
    } catch (e) { flash("Nem sikerült bekapcsolni: " + e.message, 6000); }
  }

  // ---------- heti ütemezés a telefonra ----------
  // A telefon csak a lista-kulcsot ismeri, ezért a heti tervet azzal titkosítva tükrözzük:
  // users/{uid}/sched/{hétfő} (ez és a jövő hét), sched/vaz (az alapváz, ha egy hétre még nincs semmi)
  // és sched/config (a fiók nevei: blokkok, területek).
  // Csak a laptop írja; a telefon olvassa.
  let schedTimer = null;
  // Egy hét a telefonnak. A kiesett napok is átmennek (off), a telefon csak megjeleníti őket; ifthen = a hét
  // ha–akkor terve, kész mondatként (a fókusz nem megy át).
  const schedDoc = (w) => ({ week: w, rows: weekSchedule(w).map((r, i) => (state.offDays[addDays(w, i)] ? { ...r, off: true } : r)), ifthen: ifThenText(closingFor(w)) });
  // A kikapcsolt Egyensúly modul kapcsolati irányai rejtettként mennek át, így a telefonon sem látszanak.
  const configDoc = () => ({
    blocks: blocksAll().map((b) => ({ id: b.k, label: b.label, color: b.c, hidden: b.hidden })),
    areas: areasAll().map((a) => ({ id: a.k, label: a.label, kind: a.kind, social: a.social, hidden: a.hidden })),
    relations: SETUP().relations.map((r) => ({ id: r.id, label: r.label, hidden: !!r.hidden || !moduleOn("balance") })),
    rests: restsAll().map((r) => ({ id: r.k, label: r.label, hidden: r.hidden })),
    tooks: tooksAll().map((x) => ({ id: x.k, label: x.label, hidden: x.hidden })),
  });
  // Ha az első vasárnapról nem készül kiértékelés, a telefon se írja ki, hogy nyitva van (csak új fióknál megy át).
  const noReportField = () => (firstWeekSkipped() ? { noReport: state.trackingStart } : {});
  function mirrorSched() {
    if (DEMO) return;
    clearTimeout(schedTimer);
    schedTimer = setTimeout(async () => {
      if (!state || !listKey || !user) return;
      try {
        const cur = weekKey(), now = Date.now(), ref = userRef().collection("sched");
        const docs = [cur, addDays(cur, 7)].map((w) => [w, schedDoc(w)]);
        // auto: a telefon automatikus heti tételei (ott dow: 0 = vasárnap … 6 = szombat).
        const auto = state.autoItems.filter((a) => a.text && a.text.trim()).map((a) => ({ key: a.id, block: a.block, text: a.text.trim(), dow: a.dow % 7, hour: a.hour }));
        // Egyszeri tétel: date van, dow nincs (a régi telefonverzió ezért kihagyja).
        const quarter = quarterTask();
        if (quarter) auto.push(quarter);
        docs.push(["vaz", { vaz: planFor(cur).days, note: state.planNote || "", auto, ...noReportField() }]);
        // config: a telefon ebből rajzolja a blokkokat és a napi kártya területeit (csak ami ott kell).
        docs.push(["config", configDoc()]);
        await Promise.all(docs.map(async ([id, body]) => ref.doc(id).set({ updatedAt: now, blob: await HidCrypto.sealObj(listKey, body) })));
      } catch { /* következő szerkesztéskor újra próbálja */ }
    }, 800);
  }

  // ---------- a laptopon beírt napi kártyák a telefonra ----------
  // A telefon a fő kulcsot nem ismeri, ezért a laptopos válaszokat (state.checkins, az időbélyegekkel)
  // a lista-kulccsal is feltesszük: users/{uid}/daysync/{nap}. A telefon kérdésenként a később
  // módosítottat veszi át. Csak a laptop írja; az utolsó 14 nap megy (a telefon is ennyit tart).
  const MIRROR_DAYS = 14;
  let daysTimer = null, daysQueue = new Set(), daysAll = false;
  function mirrorDays(list) {
    if (DEMO) return;
    if (list) list.forEach((d) => daysQueue.add(d)); else daysAll = true;
    clearTimeout(daysTimer);
    daysTimer = setTimeout(async () => {
      if (!state || !listKey || !user) return; // a kulcs/állapot betöltésekor újra meghívódik
      const from = addDays(todayStr(), -(MIRROR_DAYS - 1));
      if (daysAll) Object.keys(state.checkins).forEach((d) => daysQueue.add(d));
      const todo = [...daysQueue].filter((d) => d >= from); daysQueue = new Set(); daysAll = false;
      try {
        const now = Date.now(), ref = userRef().collection("daysync");
        await Promise.all(todo.filter((d) => state.checkins[d]).map(async (d) =>
          ref.doc(d).set({ updatedAt: now, blob: await HidCrypto.sealObj(listKey, { date: d, ...state.checkins[d] }) })));
      } catch { todo.forEach((d) => daysQueue.add(d)); /* következő szerkesztéskor újra próbálja */ }
    }, 800);
  }

  function shopBoxHtml() {
    if (shopState === "error") return `<p class="small bad">A telefonos vásárlási lista nem érhető el (nincs internet, vagy nem sikerült visszafejteni).</p>`;
    if (shopState === "none") return `<div class="shop-box">
        <div class="suggest-h">${icon("route", "icon icon-sm")} Legyen elérhető a telefonon is</div>
        <p class="small">Itt írod be a tételeket, a telefonon pipálod ki, amikor megvetted. A lista egy külön lista-kulccsal lesz titkosítva, amit a telefon is ismer; a többi adatodat továbbra is csak a fő kulcs nyitja.</p>
        <button class="btn btn-dark" data-act="shopSetup">Bekapcsolás és telefon párosítása</button></div>`;
    if (shopState !== "on") return "";
    return `<div class="shop-box">
        ${showCode
          ? `<div class="suggest-h">QR-kód a telefonhoz</div>
             ${pairQrHtml()}
             <p class="small">Olvasd be a telefon kamerájával: megnyílik a Híd, és a bejelentkezés után a párosítás magától megtörténik (egyszer kell). Ne mutasd meg és ne küldd el senkinek: aki ismeri, a vásárlási listádat, a heti tervedet és az ágaid nevét látja (mást nem).</p>
             <details class="pair-manual"><summary class="small">Nem működik a QR-kód?</summary>
               <p class="small">A telefonon nyisd meg: <b class="font-data">${esc(phoneUrl())}</b>, jelentkezz be, és a „Párosítás” résznél add meg ezt a kódot:</p>
               <div class="pair-code font-data">${esc(shopCode || "")}</div>
               <button class="link" data-act="shopCopy">Kód másolása</button></details>
             <button class="link" data-act="shopCode">Elrejtés</button>`
          : `<span class="small">A lista a párosított telefonnal szinkronban van. </span><button class="link" data-act="shopCode">Telefon párosítása (QR-kód)</button>`}
      </div>`;
  }
  // A telefonos app címe, és a párosító QR-kód: a cím + a kód a # után (a # utáni rész nem megy
  // el a szerverre; a telefon beolvasás után azonnal törli a címsorból).
  const phoneUrl = () => new URL("../", location.href).href;
  function pairQrHtml() {
    if (!shopCode || typeof HidQR === "undefined") return "";
    try { return `<div class="pair-qr">${HidQR.svg(phoneUrl() + "#par=" + shopCode)}</div>`; } catch { return ""; }
  }

  // Vásárlási lista összesítő: ami még hátra van, ami megvan, és egy sáv az arányukról.
  // Az összegek ezer forintban ("k") értendők: 25 = 25 000 Ft.
  function wishTotalHtml() {
    const sum = (arr) => arr.reduce((a, w) => a + (Number(w.price) || 0), 0);
    const list = wishList();
    const left = sum(list.filter((w) => !w.done)), bought = sum(list.filter((w) => w.done)), all = left + bought;
    if (!all) return "";
    const k = (n) => (Math.round(n * 10) / 10).toLocaleString("hu-HU") + "k";
    return `<div class="wish-total">
      <div class="between"><span>Még hátra: <b class="font-data">${k(left)}</b></span><span class="small font-data">megvéve ${k(bought)} / ${k(all)}</span></div>
      <div class="wish-bar"><i style="width:${(bought / all) * 100}%"></i></div>
    </div>`;
  }

  function incomeHistoryHtml() {
    const rows = Object.entries(state.incomeHistory).sort((a, b) => (a[0] < b[0] ? 1 : -1));
    if (!rows.length) return "";
    const names = Object.fromEntries(SETUP().incomeSources.map((x) => [x.id, x.label]));
    return `<div class="kicker" style="margin-top:16px">Korábbi hónapok</div><div class="inc-hist">${rows.map(([m, v]) => {
      const parts = Object.entries(v).filter(([k]) => names[k]);
      const detail = parts.length > 1 ? ` <span class="small">(${parts.map(([k, x]) => `${esc(names[k].toLowerCase())} ${fmtHUF(x)}`).join(" · ")})</span>` : "";
      return `<div class="between"><span>${fmtMonth(m)}</span><span class="font-data">${fmtHUF(incomeSum(v))}${detail}</span></div>`;
    }).join("")}</div>`;
  }

  const weekRange = (monday) => `${fmtShort(monday)} – ${fmtShort(addDays(monday, 6))}`;
  const latestReport = () => Object.values(state.reports).sort(byWeekDesc)[0] || null;
  function incomeLevel(n) {
    if (!hasThresholds()) return "";
    if (n < T().min) return `a minimum (${fmtHUF(T().min)}) alatt`;
    if (n < T().midLow) return "a minimum felett, a köztes sáv alatt";
    if (n <= T().midHigh) return "a köztes sávban";
    if (n < T().big) return "a köztes sáv felett";
    return "elérte a nagy célt";
  }

  // Egy „Erre érdemes ránézni” tétel: a kérdés, és ahol van, a gyors válaszok (lezárva csak a választott látszik).
  function lookItemHtml(r, it) {
    const answers = r.answers || {}, key = lookKey(it), opts = lookOptions(it), open = isOpenReport(r);
    const shown = open ? opts : opts.filter(([v]) => answers[key] === v);
    const area = (it.kind === "area" || it.kind === "open") && areasAll().find((a) => a.k === it.id);
    const why = area && area.why ? `<div class="small">Miért: ${esc(area.why)}</div>` : "";
    return `<li>${icon("info", "icon icon-sm")}<div>${esc(lookText(it, answers))}${why}${shown.length ? `<div class="opts look-ans">${shown.map(([v, l]) =>
      `<button class="opt${answers[key] === v ? " on" : ""}" data-act="look" data-w="${r.week}" data-id="${esc(key)}" data-v="${v}" aria-pressed="${answers[key] === v}"${open ? "" : " disabled"}>${l}</button>`).join("")}</div>` : ""}</div></li>`;
  }
  function lookHtml(r) {
    const list = (part) => `<ul class="r-list r-alerts r-look">${part.map((it) => lookItemHtml(r, it)).join("")}</ul>`;
    const look = lookShown(r), more = look.slice(LOOK_MAIN);
    if (!look.length) return `<p class="small">Ezen a héten nincs külön jelzés.</p>`;
    return list(look.slice(0, LOOK_MAIN)) + (more.length
      ? `<details class="look-more no-print"${lookMore ? " open" : ""}><summary>További jelzések: ${more.length}</summary>${list(more)}</details>` : "");
  }

  // A kiértékelt hét ha–akkor terve és a visszajelzés róla (egy koppintás, kihagyható; lezárva csak a választott látszik).
  function feedbackHtml(r) {
    const c = closingFor(r.week), text = ifThenText(c), open = isOpenReport(r);
    if (!text) return "";
    const shown = open ? FEEDBACK : FEEDBACK.filter(([v]) => c.feedback === v);
    return `<p class="ifthen">${esc(text)}</p>${shown.length ? `<div class="opts look-ans">${shown.map(([v, l]) =>
      `<button class="opt${c.feedback === v ? " on" : ""}" data-act="closeFb" data-w="${r.week}" data-v="${v}" aria-pressed="${c.feedback === v}"${open ? "" : " disabled"}>${l}</button>`).join("")}</div>` : ""}`;
  }
  const ifThenPreview = (c) => { const t = ifThenText(c); return t ? `Így jelenik meg: <b>${esc(t)}</b>` : "Akkor jelenik meg, ha mindkét mező ki van töltve."; };
  const closePrint = (monday) => weekFocusHtml(monday) || `<p class="small">Nincs kitöltve.</p>`;
  // A zárólépés: nyitott hétnél űrlap, lezártnál az, ami a következő hétre készült (ha készült).
  function closingHtml(r) {
    const next = addDays(r.week, 7), c = closingFor(next);
    if (!isOpenReport(r)) return weekFocusHtml(next);
    const goals = planFor(next).targets;
    const areas = [...wheelAreas().filter((a) => Number(goals[a.k]) || a.k === c.focus), ...openAreas()];
    const cues = wheelAreas().filter((a) => a.cue.trim()).sort((a, b) => (b.k === c.focus) - (a.k === c.focus)).slice(0, 3);
    const field = (f, label, v, ph) => `<label class="lbl">${label}<textarea class="field-input" rows="2" maxlength="160" data-closing="${r.week}|${f}" placeholder="${esc(ph)}">${esc(v)}</textarea></label>`;
    // A PDF-be az űrlap helyett csak a kész fókusz és mondat kerül (closePrint; gépelés közben is frissül).
    return `<div class="print-only" id="closePrint">${closePrint(next)}</div><div class="no-print"><div class="q-l">Mi legyen a hét fókusza? <span class="small">(egy terület, kihagyható)</span></div>
      <div class="opts">${areas.map((a) => `<button class="opt${c.focus === a.k ? " on" : ""}" style="--c:var(--c-${a.c})" data-act="closeFocus" data-w="${r.week}" data-v="${a.k}" aria-pressed="${c.focus === a.k}">${esc(a.label || "(név nélkül)")}</button>`).join("")}</div>
      <div class="q-l close-h">Ha–akkor terv <span class="small">(kihagyható)</span></div>
      ${c.skip ? `<p class="small">Erre a hétre nem kell. <button class="link" data-act="closeSkip" data-w="${r.week}">Mégis írok egyet</button></p>` : `
      <div class="two">${field("ifText", "Ha …", c.ifText ?? suggestIf(r), "egy helyzet, ami biztosan előjön")}${field("thenText", "… akkor …", c.thenText || "", "egy kicsi, konkrét lépés, amit akkor is meg tudsz csinálni")}</div>
      ${cues.length ? `<div class="opts close-cues"><span class="small">Horgony a „Ha” mezőbe:</span>${cues.map((a) => `<button class="opt" data-act="closeCue" data-w="${r.week}" data-v="${a.k}">${esc(a.cue.trim())}</button>`).join("")}</div>` : ""}
      <p class="small" id="ifThenNow">${ifThenPreview({ ...c, ifText: c.ifText ?? suggestIf(r) })}</p>
      <button class="link" data-act="closeSkip" data-w="${r.week}">Ezen a héten nem kell</button>`}</div>`;
  }
  // Egy hét fókusza és ha–akkor terve, két külön sorban (a heti terv fölött és a lezárt kiértékelés végén).
  function weekFocusHtml(monday) {
    const f = focusArea(monday), t = ifThenText(closingFor(monday));
    return f || t ? `<div class="week-focus">${f ? `<p><b>Fókusz:</b> <span class="focus-tag" style="--c:var(--c-${f.c})"><i></i>${esc(f.label || "(név nélkül)")}</span></p>` : ""}${t ? `<p class="ifthen">${esc(t)}</p>` : ""}</div>` : "";
  }

  function reportHtml(r) {
    const v2 = r.v === 2, open = isOpenReport(r);
    const status = !v2 ? "Végleges" : open ? "Hétfő éjfélig nyitva" : r.closedBy === "user" ? `Lezárva: ${fmtStamp(r.closedAt)}` : "Magától lezárult";
    const sec = (title, body, c = "green") => `<section class="r-sec">${eyebrow(title, c)}${body}</section>`;
    // Amelyik terület benne volt a hét céljai között, az a tervhez mér („n / cél”); a „csak gyűjtő” és a
    // nyitva tartott terület (nincs a célok között) a hét 7 napjához, tervvonal nélkül („N nap”). Régi anyagban
    // csak az a sor jelenik meg, amelyikhez akkor volt adat; a megszüntetett terület csak, ha volt rá idő.
    const tg = r.targets || {}, ra = r.areas || {};
    const areaName = (a) => `<span class="r-al">${esc(a.label)}</span>`, counts = (a) => (v2 && a.counts ? `<span class="small r-counts">${esc(a.counts)}</span>` : "");
    const areaRow = (a) => {
      const k = a.k, n = ra[k] || 0;
      if (a.hidden && !n) return "";
      if (k in tg) {
        const t = tg[k] || 0, w = t ? (Math.min(n / t, 1.5) / 1.5) * 100 : n ? 100 : 0;
        return `<div class="r-area">${areaName(a)}<span class="r-bar"><i style="width:${w}%;background:var(--c-${a.c})"></i><b style="left:${100 / 1.5}%"></b></span><span class="font-data r-n">${n} / ${t}</span>${counts(a)}</div>`;
      }
      if (!(k in ra)) return "";
      return `<div class="r-area">${areaName(a)}<span class="r-bar"><i style="width:${(n / 7) * 100}%;background:var(--c-${a.c})"></i></span><span class="font-data r-n">${n} nap</span>${counts(a)}</div>`;
    };
    const areaRows = areasAll().map(areaRow).join("");
    const sa = socialArea();
    const p = r.plan, s = r.social;
    const took = r.took.length
      ? `<ul class="r-list">${r.took.map((x) => `<li>${WEEKDAYS[isoDow(x.day)]}: ${PLAN_ANS[x.plan]}${x.reasons.length ? " — " + x.reasons.map((k) => esc(v2 ? tookLabel(k) : TOOK_V1[k] || tookLabel(k))).join(", ") : ""}</li>`).join("")}</ul>` : "";
    const dayLetters = ["H", "K", "Sze", "Cs", "P", "Szo", "V"];
    const ebars = r.energy.map((e, i) => `<div class="r-eday"><span class="ebar big"><i style="height:${(e || 0) * 20}%"></i></span><span class="small font-data">${e ?? "–"}</span><span class="small">${dayLetters[i]}</span></div>`).join("");
    const inc = r.income;
    const feedback = v2 ? feedbackHtml(r) : "", closing = v2 ? closingHtml(r) : "";
    return `<article class="card report" id="report">
      <header class="r-head"><div class="kicker">Heti kiértékelés</div><h2 class="font-display">${weekRange(r.week)}</h2>
        <div class="small">${status} · kitöltött napok: ${r.filled} / 7 · készült: ${fmtStamp(r.generatedAt)}</div></header>
      ${feedback ? sec("A hét ha–akkor terve", feedback, "gold") : ""}
      ${r.story && r.story.length ? sec("A hét története", `<ul class="r-list r-story">${r.story.map((x) => `<li><b>${WEEKDAYS[isoDow(x.day)]}</b> · ${esc(x.text)}</li>`).join("")}</ul>`, "blue") : ""}
      ${r.schedule ? sec("A hét terve", scheduleTableHtml(r.week, r.schedule, false, r.offDays || []), "purple") : ""}
      ${sec("Hová ment a hét (nap / terv)", `<div class="r-areas">${areaRows}</div>${r.offDays && r.offDays.length ? `<p class="r-off">${icon("pause", "icon icon-sm")} ${r.offDays.length} nap kiesés (${r.offDays.map((d) => WEEKDAYS[isoDow(d)].toLowerCase()).join(", ")}) — a terv ehhez arányosan kisebb.</p>` : ""}<p class="small">A függőleges vonal a heti terv; ami túlmegy rajta, az több a tervezettnél.${r.week === state.firstWeek ? ` Ez az első, csonka hét (${fmtShort(state.trackingStart)} óta), ezért a terv alatti részre most nem kérdez rá.` : ""}</p>`)}
      ${sec("Ment a terv szerint a nap?", `<div class="r-kv"><span>igen <b class="font-data">${p.igen}</b></span><span>részben <b class="font-data">${p.reszben}</b></span><span>nem <b class="font-data">${p.nem}</b></span></div>${took}`, "gold")}
      ${sec("Energia", `<div class="r-energy">${ebars}</div><p class="small">Átlag: <b class="font-data">${r.energyAvg != null ? round1(r.energyAvg) : "–"}</b>${r.energyPrev != null ? ` · az előző hetek átlaga: <b class="font-data">${round1(r.energyPrev)}</b>` : ""}</p>`, "blue")}
      ${sec("Napi állapot", `<div class="r-kv">${restsAll().filter((x) => (r.rest || {})[x.k] || (!x.hidden && (!r.rest || x.k in r.rest))).map((x) => `<span><i style="background:var(--c-${x.c})"></i>${esc(x.label)} <b class="font-data">${(r.rest || {})[x.k] || 0}</b></span>`).join("")}</div>`, "gold")}
      ${sa || s.n ? sec(`${esc(sa ? sa.label : "Társas")} idő`, s.n
        ? `<div class="r-kv"><span>alkalom <b class="font-data">${s.n}</b></span><span>terven kívül <b class="font-data">${s.offPlan}</b></span>${s.irany.igen + s.irany.jolesett ? `<span>az irányomba vitt <b class="font-data">${s.irany.igen}</b></span><span>csak jólesett <b class="font-data">${s.irany.jolesett}</b></span>` : ""}</div>
           ${s.cost.ido + s.cost.penz + s.cost.fokusz ? `<p class="small">Sokat vitt el: idő ${s.cost.ido} · pénz ${s.cost.penz} · fókusz ${s.cost.fokusz} alkalommal</p>` : ""}`
        : `<p class="small">Ezen a héten nem volt jelölt társas alkalom.</p>`, "purple") : ""}
      ${moduleOn("income") && (incomeSources().length || inc.total) ? sec(`Bevétel · ${fmtMonth(inc.month)}`, inc.total == null ? `<p class="small">Nincs adat erre a hónapra.</p>` : `<p><b class="font-data">${fmtHUF(inc.total)}</b>${hasThresholds() ? ` — ${incomeLevel(inc.total)}` : ""}${inc.open ? " (a hónap még tartott, amikor ez készült)" : ""}.</p>`) : ""}
      ${r.todos && v2 ? sec("Nyitott teendők a hét végén", (() => {
        const list = blocksAll().filter((b) => r.todos[b.k]);
        return `<div class="r-kv">${list.map((b) => `<span><i style="background:var(--c-${b.c})"></i>${esc(b.label)} <b>${LOAD_LEVELS[loadLevel(r.todos[b.k].score)]}</b> (${r.todos[b.k].open} db)${r.todos[b.k].later ? `<span class="r-later"> · kilátásban: ${r.todos[b.k].later}</span>` : ""}</span>`).join("")}</div>`;
      })(), "gold") : ""}
      ${r.todos && !v2 ? sec("Nyitott teendők a hét végén", `<div class="r-kv">${blocksAll().filter((b) => r.todos[b.k] || !b.hidden).map((b) => `<span><i style="background:var(--c-${b.c})"></i>${esc(b.label)} <b class="font-data">${r.todos[b.k] ? r.todos[b.k].open : 0}</b>${r.todos[b.k] && r.todos[b.k].later ? `<span class="r-later"> · kilátásban: ${r.todos[b.k].later}</span>` : ""}</span>`).join("")}</div>`, "gold") : ""}
      ${v2 ? "" : sec("Figyelmet kér", alertsShown(r).length ? `<ul class="r-list r-alerts">${alertsShown(r).map((a) => `<li>${icon("alert", "icon icon-sm")} ${esc(a)}</li>`).join("")}</ul>` : `<p class="small">Nincs jelzés ezen a héten.</p>`, "danger")}
      ${r.ok.length ? sec("Rendben", `<ul class="r-list r-alerts r-ok">${r.ok.map((a) => `<li><span class="ok-box">${icon("check", "icon")}</span> ${esc(a)}</li>`).join("")}</ul>`) : ""}
      ${v2 ? sec("Erre érdemes ránézni", lookHtml(r), "gold") : ""}
      ${closing ? sec(`A következő hétre · ${weekRange(addDays(r.week, 7))}`, closing, "purple") : ""}
      ${open ? `<div class="r-close between no-print"><span class="small">Hétfő éjfélkor magától is lezárul.</span><button class="btn btn-dark" data-act="closeWeek" data-w="${r.week}">Lezárom a hetet</button></div>` : ""}
    </article>`;
  }

  // Heti ütemezés táblázat. Szerkeszthetőn csak a Blokk és a Kimenet írható, és a sor végén
  // ki-be kapcsolható a kiesett nap (lejátszás ↔ szünet jel). `off`: a kiesett napok listája.
  const scheduleTableHtml = (monday, rows, editable, off = []) => scheduleTable(scheduleRows(monday, rows, editable, off));
  const scheduleTable = (rows) => `<table class="wp"><thead><tr><th>Nap</th><th>Blokk</th><th>Kimenet</th><th aria-label="Kiesés"></th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
  function scheduleRows(monday, rows, editable, off) {
    const today = todayStr();
    const cell = (n, f, v) => editable
      ? `<textarea class="wp-in" rows="1" data-wp="${monday}|${n}|${f}" aria-label="${WEEKDAYS[n]} — ${f === "blokk" ? "Blokk" : "Kimenet"}">${esc(v)}</textarea>`
      : `<div class="wp-tx">${v ? esc(v) : '<span class="faint">–</span>'}</div>`;
    return rows.map((r, i) => {
      const n = i + 1, d = addDays(monday, i), isOff = off.includes(d);
      const cls = [d === today && "wp-today", isOff && "wp-off"].filter(Boolean).join(" ");
      const sw = editable
        ? `<button class="wp-sw" data-act="offDay" data-v="${d}" aria-pressed="${isOff}" title="${isOff ? "Kiesett nap — visszaállítás" : "Kiesett nap jelölése"}" aria-label="${WEEKDAYS[n]}: ${isOff ? "kiesett nap, visszaállítás" : "kiesett nap jelölése"}">${icon(isOff ? "pause" : "play", "icon icon-sm")}</button>`
        : isOff ? `<span class="wp-sw" aria-label="kiesett nap">${icon("pause", "icon icon-sm")}</span>` : "";
      return `<tr${cls ? ` class="${cls}"` : ""}><th scope="row">${WEEKDAYS[n]}<span class="small">${fmtShort(d)}</span>${isOff ? '<span class="wp-offl">kiesett nap</span>' : ""}</th><td>${cell(n, "blokk", r.blokk)}</td><td>${cell(n, "kimenet", r.kimenet)}</td><td class="wp-swc">${sw}</td></tr>`;
    });
  }
  // Ha a bevezetés vasárnap ért véget, aznap az első terv 8 napos: a mai vasárnap és a következő hét együtt látszik.
  const firstPlanToday = () => !!state.firstWeek && state.firstWeek === weekKey() && isoDow(todayStr()) === 7 && ymd(new Date(state.setup.doneAt)) === todayStr();
  const shownWeek = () => schedWeek || (firstPlanToday() ? addDays(weekKey(), 7) : weekKey());
  const shownWeeks = () => { const w = shownWeek(), cur = weekKey(); return firstPlanToday() && w === addDays(cur, 7) ? [cur, w] : [w]; };
  function scheduleCardHtml() {
    const cur = weekKey(), w = shownWeek(), weeks = shownWeeks(), eight = weeks.length === 2;
    const label = eight ? "Az első terved" : w === cur ? "Ez a hét" : w === addDays(cur, 7) ? "Jövő hét" : w === addDays(cur, -7) ? "Múlt hét" : "";
    const edited = weeks.some((x) => state.weekPlans[x]);
    const rows = weeks.flatMap((x) => scheduleRows(x, weekSchedule(x), !IS_PHONE, offIn(weekDays(x))).slice(eight && x === cur ? 6 : 0));
    const cues = IS_PHONE ? [] : wheelAreas().filter((a) => a.cue.trim()); // a rutinok horgonyai, csak a gépen
    return `<div class="card no-print">
      <div class="between">${eyebrow("A hét terve", "purple")}
        <div class="wp-nav"><button class="icon-btn" data-act="wpWeek" data-v="-7" aria-label="Előző hét">‹</button>
          <span class="font-data">${label ? `<b>${label}</b> · ` : ""}${eight ? `${fmtShort(todayStr())} – ${fmtShort(addDays(w, 6))}` : weekRange(w)}</span>
          <button class="icon-btn" data-act="wpWeek" data-v="7" aria-label="Következő hét">›</button></div></div>
      ${cues.length ? `<p class="small cues">${cues.map((a) => `<span><b>${esc(a.label)}:</b> ${esc(a.cue.trim())}</span>`).join(" · ")}</p>` : ""}
      ${weekFocusHtml(w)}
      ${scheduleTable(rows)}
      <div class="between" style="margin-top:10px"><span class="small">${esc(state.planNote || "")}</span>
        ${!IS_PHONE && edited ? `<button class="link" data-act="wpReset">Visszaállítás az alapvázra</button>` : ""}</div>
    </div>`;
  }

  // A jövő héttől más heti célok (a heti kiértékelés gyors válaszaiból).
  function planNextHtml() {
    const cur = planFor(todayStr()).targets, next = planFor(addDays(weekKey(), 7)).targets;
    const diff = wheelAreas().filter((a) => (Number(cur[a.k]) || 0) !== (Number(next[a.k]) || 0));
    return diff.length ? `Jövő héttől: ${diff.map((a) => `${esc(a.label)} ${Number(next[a.k]) || "szünetel"}`).join(", ")}` : "";
  }
  function planEditorHtml() {
    const p = planFor(todayStr()), A = state.alerts;
    const days = Object.entries(WEEKDAYS).map(([n, l]) => `<label class="lbl">${l}<input class="field-input" data-plan-day="${n}" value="${esc(p.days[n] || "")}"></label>`).join("");
    const targets = wheelAreas().map((a) => `<label class="lbl">${esc(a.label)}<input type="number" min="0" max="7" class="field-input font-data" data-plan-target="${a.k}" value="${p.targets[a.k] ?? 0}"></label>`).join("");
    const social = Object.entries(WEEKDAYS).map(([n, l]) => `<button class="opt${p.socialDays.includes(+n) ? " on" : ""}" data-act="planSocial" data-v="${n}">${l}</button>`).join("");
    const al = [["healthDays", "Egészség: ennyi nap után jelez"], ["idleWeeks", "Terület vagy lista: ennyi hét érintetlenség után jelez"], ["relDays", "Kapcsolatok: irányonként ennyi nap lépés nélkül jelez"]].filter(([k]) => k === "idleWeeks" || moduleOn("balance"))
      .map(([k, l]) => `<label class="lbl">${l}<input type="number" min="1" class="field-input font-data" data-field="alerts.${k}" value="${A[k]}"></label>`).join("");
    return `<details class="card no-print plan-ed"${planOpen ? " open" : ""}><summary>${eyebrow("Heti terv és jelzések beállítása", "purple")}<div class="plan-next small" id="planNext">${planNextHtml()}</div></summary>
      <p class="desc">A változtatás ettől a héttől érvényes (a következő hetekre is), a korábbi hetek a saját akkori tervükhöz mérődnek. Ez a terv ${fmtDate(p.from === state.firstWeek ? state.trackingStart : p.from)} óta érvényes.</p>
      <div class="kicker">A hét napjai</div><div class="stack tight">${days}</div>
      <div class="kicker" style="margin-top:18px">Heti cél: hány napon jusson rá idő</div><div class="grid3">${targets}</div>
      <div class="kicker" style="margin-top:18px">Tervezett társas napok</div><div class="opts">${social}</div>
      <div class="kicker" style="margin-top:18px">Jelzések</div><div class="stack tight">${al}</div>
      <div class="kicker" style="margin-top:18px">Megjegyzés a heti tervhez</div>
      <p class="small" style="margin:0 0 8px">A heti terv alatt és a telefonon is látszik.</p>
      <textarea class="field-input" rows="2" data-field="planNote" placeholder="pl. a blokkok a munkaidőn felül értendők">${esc(state.planNote || "")}</textarea>
      <div class="kicker" style="margin-top:18px">Automatikus heti tételek a telefonon</div>
      <p class="small" style="margin:0 0 8px">A megadott nap és óra után, amikor először megnyitod a telefonos appot, a tétel a blokk tetejére kerül. Hetente egyszer; ha az előző még nyitott, nem tesz mellé újat. A párosított telefonon működik.</p>
      ${autoEditorHtml()}
    </details>`;
  }
  function autoEditorHtml() {
    const opt = (list, cur) => list.map(([v, l]) => `<option value="${v}"${String(cur) === String(v) ? " selected" : ""}>${esc(l)}</option>`).join("");
    const blocks = blocksList().map((b) => [b.k, b.label]), days = Object.entries(WEEKDAYS);
    const rows = state.autoItems.map((a) => `<div class="auto-row">
        <input class="field-input" data-auto="${a.id}|text" value="${esc(a.text)}" placeholder="a tétel szövege" aria-label="Tétel szövege">
        <select class="field-input" data-auto="${a.id}|block" aria-label="Blokk">${opt(blocks, a.block)}</select>
        <select class="field-input" data-auto="${a.id}|dow" aria-label="Nap">${opt(days, a.dow)}</select>
        <label class="auto-h"><input type="number" min="0" max="23" class="field-input font-data" data-auto="${a.id}|hour" value="${a.hour}" aria-label="Óra"><span>óra</span></label>
        <button class="icon-btn" data-act="autoDel" data-id="${a.id}" aria-label="Törlés">${icon("trash", "icon icon-sm")}</button>
      </div>`).join("");
    return `<div class="stack tight">${rows || `<div class="empty">Nincs automatikus tétel.</div>`}</div>
      <button class="link" data-act="autoAdd" style="margin-top:8px">+ Új automatikus tétel</button>`;
  }

  const VIEWS = {
    overview(D) {
      const weekly = D.watched.map(({ label: l, sum: s, c }) => `
        <div class="mini" style="background:var(--c-${c}-tint);border-color:color-mix(in srgb, var(--c-${c}) 30%, var(--border))">
          <div class="mini-l">${esc(l)}</div>
          <div class="font-display mini-n">${loadText(s).level} <span class="mini-c">${loadText(s).n}</span></div>
          <div class="mini-s">${s.editedThisWeek} frissült e héten</div>
        </div>`).join("");
      const latest = latestReport();
      const fresh = latest && state.reportSeen !== latest.week
        ? card(`<div class="between"><div class="celebrate">${icon("calendar")} ${isOpenReport(latest) ? "Nyitva a heti kiértékelés" : "Elkészült a heti kiértékelés"} (${weekRange(latest.week)})</div>
            <button class="btn btn-dark" data-act="go" data-v="weekly">Megnyitás</button></div>`, null, 'style="background:var(--c-green-tint);border-color:var(--c-green)"')
        : "";
      const quarter = quarterDue();
      const quarterCard = quarter ? card(`<div class="between"><div class="celebrate">${icon("compass")} Negyedéves felülvizsgálat (${quarterRange(quarter)})</div>
            <button class="btn btn-dark" data-act="openQuarter">Megnyitás</button></div>`, null, 'style="background:var(--c-blue-tint);border-color:var(--c-blue)"') : "";
      const noData = !D.week7.filled, ifThen = ifThenText(closingFor(weekKey()));
      return `<div class="stack">
        ${fresh}${quarterCard}
        ${ifThen ? `<div class="week-focus"><p class="ifthen">${esc(ifThen)}</p></div>` : ""}
        ${!moduleOn("wheels") ? "" : `<div>${eyebrow("Élet-kerék — hová ment az elmúlt 7 nap")}<div class="card wheel-card">${wheelSvg(D)}${openSignalsHtml(D)}
          <p class="wheel-note">${noData ? "Még nincs napi bejegyzés. A telefonon (Jegyzet alatt) vagy itt, a Napi napló fülön töltheted ki. " : ""}Minél nagyobb a szelet, annál több jutott rá. A szaggatott kör a heti terved; a halvány sáv rajta túl bónusz: több a tervezettnél.${D.off7 ? ` Az elmúlt 7 napban ${D.off7} nap kiesés volt, a célok ehhez arányosan kisebbek.` : ""}</p></div></div>`}
        ${weekly ? card(eyebrow("Ezen a héten — teendők", "gold") + `<div class="two">${weekly}</div>`, "gold") : ""}
        ${!incomeSources().length ? "" : !hasThresholds()
          ? card(`${eyebrow(`Havi bevétel · ${fmtMonth(state.incomeMonth)}`)}<div class="inc-total">Jelenlegi összeg: ${fmtHUF(D.totalIncome)}</div>
              <p class="small" style="margin:8px 0 0">Ha megadod a küszöbeidet a <button class="link" data-act="go" data-v="custom">Személyre szabás</button> fülön, itt egy sáv mutatja, hol tartasz hozzájuk képest.</p>`)
          : card(`${eyebrow(`Havi bevétel a küszöbökhöz képest · ${fmtMonth(state.incomeMonth)}`)}
          <div class="incbar">
            <div style="left:0;width:${pct(D.totalIncome)}%;background:var(--c-green);opacity:.85"></div>
            <div class="inc-mid" style="left:${pct(T().midLow)}%;width:${pct(T().midHigh) - pct(T().midLow)}%"></div>
            <div style="left:${pct(T().min)}%;width:2px;background:var(--c-danger)"></div>
            <div style="left:${pct(T().big)}%;width:2px;background:var(--ink)"></div>
          </div>
          <div class="inc-legend font-data"><span>0</span><span>min. ${fmtHUF(T().min)}</span><span class="inc-mid-l">köztes ${fmtHUF(T().midLow)}–${fmtHUF(T().midHigh)}</span><span>nagy cél ${fmtHUF(T().big)}</span></div>
          <div class="inc-total">Jelenlegi összeg: ${fmtHUF(D.totalIncome)}</div>`)}
        ${card(eyebrow("Mai állapot") + restDisplay(D.restToday))}
        ${moduleOn("identity") && D.mgs.achieved && D.mgDays !== null && D.mgDays < REMINDER_DELAY_DAYS ? card(`<div class="celebrate">${icon("party")} Ezt megcsináltad, élvezd ki.</div>`, null, 'style="background:var(--c-gold-tint);border-color:var(--c-gold)"') : ""}
        ${moduleOn("identity") && D.mgs.achieved && D.mgDays !== null && D.mgDays >= REMINDER_DELAY_DAYS && state.mediumGoalReminder ? card(`<p class="reminder">${esc(state.mediumGoalReminder)}</p>`, null, 'style="background:var(--c-gold-tint);border-color:var(--c-gold)"') : ""}
      </div>`;
    },

    identity(D) {
      const ta = (f, rows, ph) => `<textarea class="bare-textarea" rows="${rows}" data-field="${f}" placeholder="${esc(ph)}">${esc(state[f])}</textarea>`;
      const whyField = (f) => `<div class="kicker" style="margin-top:12px">Miért fontos ez nekem? <span class="small">(nem kötelező)</span></div>${ta(f, 2, "A negyedéves felülvizsgálatnál látod újra.")}`;
      return `<div class="stack">
        ${card(eyebrow(icon("sparkle", "icon icon-sm") + " Döntés — nem cél, hanem állapot") + ta("identity", 3, "Az az ember vagyok, aki…"))}
        ${card(eyebrow("Nagy cél") + ta("bigGoal", 5, "A nagy cél leírása…") + whyField("bigGoalWhy"))}
        ${card(eyebrow("Köztes cél", "gold") + ta("mediumGoal", 4, "A köztes cél leírása…") + whyField("mediumGoalWhy") + `
          <div class="card-foot">${!D.mgs.achieved
            ? `<button class="btn btn-gold" data-act="mgDone">${icon("check", "icon icon-sm")} Elértem a köztes célt</button>`
            : `<div class="between"><span class="small">Elérve: ${fmtDate(D.mgs.achievedDate)} (${D.mgDays} napja)</span><button class="link" data-act="mgUndo">Visszavonás</button></div>`}
          </div>
          <div class="kicker" style="margin-top:16px">Emlékeztető az elérés után ${REMINDER_DELAY_DAYS} nappal <span class="small">(nem kötelező)</span></div>
          ${ta("mediumGoalReminder", 3, "Mit mondjon neked az app, amikor az ünneplés lejárt?")}`)}
      </div>`;
    },

    log() {
      const today = todayStr(), yest = addDays(today, -1);
      const day = logDay === yest ? yest : today;
      const ci = checkin(day);
      const btn = (f, v, label, on, extra = "") => `<button class="opt${on ? " on" : ""}" data-act="ci" data-f="${f}" data-v="${v}" aria-pressed="${on}" ${extra}>${label}</button>`;
      const has = (f, v) => (ci[f] || []).includes(v);
      const areaBtn = (a) => btn("areas", a.k, esc(a.label), has("areas", a.k), `style="--c:var(--c-${a.c})"`);
      const q = (label, body) => `<div class="q"><div class="q-l">${label}</div><div class="opts">${body}</div></div>`;
      const form = `
        <div class="daypick">${[[today, "Ma"], [yest, "Tegnap"]].map(([d, l]) => `<button class="opt${d === day ? " on" : ""}" data-act="logDay" data-v="${d}">${l} · ${fmtShort(d)}</button>`).join("")}</div>
        <p class="desc">Terv (${WEEKDAYS[isoDow(day)].toLowerCase()}): ${esc(blockFor(day) || "—")}</p>
        ${q("Ment a terv szerint a nap?", Object.entries(PLAN_ANS).map(([v, l]) => btn("plan", v, l, ci.plan === v)).join(""))}
        ${ci.plan === "reszben" || ci.plan === "nem" ? q("Mi vitte el?", tooksList().map((x) => btn("took", esc(x.k), esc(x.label), has("took", x.k))).join("")) : ""}
        ${q("Energia ma <span class=\"small\">(1 = kimerült, 5 = tele)</span>", [1, 2, 3, 4, 5].map((v) => btn("energy", v, v, ci.energy === v, 'style="min-width:44px"')).join(""))}
        ${q(`Rutinok <span class="small">(amire érdemi idő ment)</span>`, areasList().filter((a) => a.kind !== "open").map(areaBtn).join(""))}
        ${openAreas().length || relationsList().length ? q(`Nyitott irányok <span class="small">(ami felé tettél valamit)</span>`, openAreas().map(areaBtn).join("")
          + relationsList().map((r) => btn("steps", r.id, esc(r.label), has("steps", r.id), 'style="--c:var(--c-purple)"')).join("")) : ""}
        ${q("Napi állapot", restsList().map((r) => btn("rest", r.k, esc(r.label), ci.rest === r.k, `style="--c:var(--c-${r.c})"`)).join(""))}
        <div class="q"><div class="q-l">Mire fogsz emlékezni ${day === yest ? "a tegnapi" : "a mai"} napból?</div>
          <textarea class="field-input anchor" data-anchor="${day}" rows="2" maxlength="300" aria-label="Horgonymondat">${esc(ci.anchor || "")}</textarea></div>`;
      // Az elmúlt 4 hét hetekre bontva (hétfőtől vasárnapig): napi állapot és alatta az energia.
      const monday = addDays(today, 1 - isoDow(today));
      const counts = {};
      const head = `<div class="wk wk-head"><span></span>${Object.values(WEEKDAYS).map((w) => `<span>${w.slice(0, w === "Szerda" || w === "Szombat" ? 3 : w === "Csütörtök" ? 2 : 1)}</span>`).join("")}</div>`;
      const weeks = [3, 2, 1, 0].map((back) => {
        const mon = addDays(monday, -7 * back);
        const en = [];
        const cells = Array.from({ length: 7 }, (_, i) => {
          const d = addDays(mon, i);
          if (d > today) return `<span class="wk-day future"><span class="dot"></span><span class="ebar"></span></span>`;
          const c = checkin(d), v = c.rest;
          if (v) counts[v] = (counts[v] || 0) + 1;
          if (c.energy) en.push(c.energy);
          return `<span class="wk-day${d === today ? " today" : ""}" title="${fmtDate(d)}${v ? " — " + esc(restOf(v).label) : ""}${c.energy ? " — energia " + c.energy : ""}">
            <span class="dot" style="background:${v ? `var(--c-${restOf(v).c})` : "var(--surface-2)"}"></span>
            <span class="ebar"><i style="height:${(c.energy || 0) * 20}%"></i></span></span>`;
        }).join("");
        const avg = en.length ? round1(en.reduce((a, b) => a + b, 0) / en.length) : null;
        return `<div class="wk"><div class="wk-l"><b>${back === 0 ? "Ez a hét" : weekRange(mon)}</b>${back === 0 ? `<span class="small">${weekRange(mon)}</span>` : ""}<span class="small">energia átlag: <b class="font-data">${avg ?? "–"}</b></span></div>${cells}</div>`;
      }).join("");
      const legend = restsShown(counts).map((r) => `<span><i style="background:var(--c-${r.c})"></i>${esc(r.label)}: <b class="font-data">${counts[r.k] || 0}</b></span>`).join("");
      return `<div class="stack">
        ${card(eyebrow("Napi kártya", "gold") + form, "gold")}
        ${card(eyebrow("Az elmúlt 4 hét") + `<p class="small" style="margin:0 0 6px">Felül a napi állapot, alatta az energia (1–5).</p>${head}${weeks}<div class="legend">${legend}</div>`)}
      </div>`;
    },

    weekly() {
      const list = Object.values(state.reports).sort(byWeekDesc);
      const r = list.find((x) => x.week === reportWeek) || list[0];
      const next = firstWeekSkipped() && weekKey() === state.firstWeek ? addDays(state.firstWeek, 13) : (() => { const d = new Date(); d.setDate(d.getDate() + ((7 - d.getDay()) % 7)); return ymd(d); })();
      const top = r
        ? `<div class="between no-print"><select class="field-input sel" data-report-week aria-label="Melyik hét">${list.map((x) => `<option value="${x.week}"${x.week === r.week ? " selected" : ""}>${weekRange(x.week)}${isOpenReport(x) ? " (nyitva)" : ""}</option>`).join("")}</select>
            <button class="btn btn-dark" data-act="print">${icon("print", "icon icon-sm")} PDF mentése</button></div>
          ${reportHtml(r)}`
        : card(`${eyebrow("Heti kiértékelés")}<p class="desc">Az első heti kiértékelés ${fmtDate(next)} napján (vasárnap) nyílik meg, a napi kártyák alapján. Addig érdemes minden nap kitölteni a napi kártyát a telefonon vagy a Napi napló fülön.</p>`);
      return `<div class="stack">${quarterHtml()}${scheduleCardHtml()}${top}${planEditorHtml()}</div>`;
    },

    paths() {
      const wl = wishList();
      const wishes = wl.length ? wl.map((w) => `
        <div class="wish${w.done ? " done" : ""}" data-id="${w.id}">
          ${w.done ? '<span class="grip" aria-hidden="true"></span>' : `<button class="grip" data-drag="wish" aria-label="Áthelyezés (húzd, vagy fel/le nyíl)">${icon("grip", "icon")}</button>`}
          <button class="box" data-act="wishToggle" data-id="${w.id}" aria-label="Kész" aria-pressed="${w.done}">${w.done ? icon("check", "icon icon-sm") : ""}</button>
          <input value="${esc(w.text)}" data-wish="${w.id}" aria-label="Tétel szövege">
          <label class="price"><input type="number" inputmode="decimal" min="0" step="any" class="font-data" data-wish-price="${w.id}" value="${w.price ?? ""}" placeholder="0" aria-label="Összeg (ezer Ft)"><span>k</span></label>
          <button class="icon-btn" data-act="wishDel" data-id="${w.id}" aria-label="Törlés">${icon("trash", "icon icon-sm")}</button>
        </div>`).join("") : `<div class="empty">Még nincs tétel a listán.</div>`;
      return `<div class="stack">
        ${card(eyebrow("Vásárlási lista", "blue") + `<p class="desc">Nagyobb, nem sürgős vásárlások, amik a terv részei. Pipálható és szerkeszthető; a kész tételek a lista aljára kerülnek.</p>
          ${shopState === "unknown" && !DEMO ? `<div class="empty">Betöltés…</div>` : `<div class="stack tight wish-list">${wishes}</div><div id="wishTotal">${wishTotalHtml()}</div>${addRow("wish", "új tétel… (pl. téli cipő)", "blue")}`}
          ${shopState === "none" ? `<p class="small" style="margin:12px 0 0">A lista a telefonon is elérhető lehet: <button class="link" data-act="go" data-v="settings">Beállítások → A telefon párosítása</button></p>` : shopState === "error" ? shopBoxHtml() : ""}`, "blue")}
        ${!moduleOn("identity") ? "" : card(eyebrow("Nagyobb célok lebontása", "purple") + `<p class="desc">Ide írd le, hogyan bontod le a nagy és köztes célt konkrét, sorban követhető lépésekre.</p>
          <textarea class="field-input" rows="6" data-field="bigGoalsBreakdown" placeholder="pl. 1) … → 2) … → 3) …">${esc(state.bigGoalsBreakdown)}</textarea>`, "purple")}
        ${!moduleOn("income") ? "" : !incomeSources().length ? card(eyebrow("Havi bevétel") + `<p class="small" style="margin:0">Nincs bevételi forrás, ezért a bevételt az app nem követi. A <button class="link" data-act="go" data-v="custom">Személyre szabás</button> fülön adhatsz hozzá.</p>`)
        : card(eyebrow("Havi bevétel bevitele") + `<div class="two">
          ${incomeSources().map((x) => `<label class="lbl">${esc(x.label)} (Ft)<input type="text" inputmode="numeric" class="field-input font-data" data-money="income.${x.id}" value="${fmtThousands(state.income[x.id])}" placeholder="0"></label>`).join("")}</div>
          <p class="small" style="margin:10px 0 0">Ez a(z) ${fmtMonth(state.incomeMonth)} bevétele. Minden hónap ${INCOME_RESET_DAY}-én nullázódik, az addigi összeg az előző hónaphoz mentődik.</p>
          ${incomeHistoryHtml()}
          <p class="small" style="margin:10px 0 0">A források neve és a küszöbök a <button class="link" data-act="go" data-v="custom">Személyre szabás</button> fülön írhatók át.</p>`)}
      </div>`;
    },

    // Beállítások: a technikai dolgok (a telefon párosítása, mentés letöltése).
    settings() {
      const pair = shopState === "unknown" && !DEMO ? `<div class="empty">Betöltés…</div>` : shopBoxHtml();
      return `<div class="stack">
        ${card(eyebrow("A telefon párosítása", "green") + `<p class="desc">A telefon egy külön lista-kulccsal olvassa az ágaid nevét, a heti tervedet és a vásárlási listát. A többi adatodat csak ez a gép nyitja. Egy telefont egyszer kell párosítani; új telefonhoz itt kérhetsz újra QR-kódot.</p>${pair}`, "green")}
        ${card(eyebrow("Mentés", "blue") + `<p class="desc">Az összes adatod egy fájlba, erre a gépre: olvashatóan és titkosítva is (a titkosított részből pontosan visszaállítható). Csak olvas, a fiókodban semmit nem változtat. A fájlban a személyes adataid olvashatók: ne küldd el senkinek.</p>
          <button class="btn btn-dark" data-act="backup"${backupBusy ? " disabled" : ""}>${backupBusy ? "Mentés készül…" : "Mentés letöltése"}</button>`, "blue")}
      </div>`;
    },

    // Személyre szabás: a fiók saját nevei (state.setup). Ami megszűnik, az csak elrejtődik: a régi adat,
    // a lezárt heti anyagok és a telefonos tételek megmaradnak, és a fül alján visszaállítható.
    custom() {
      const opt = (cur) => COLORS.map(([v, l]) => `<option value="${v}"${cur === v ? " selected" : ""}>${l}</option>`).join("");
      const S = SETUP(), p = planFor(todayStr()), wheels = moduleOn("wheels"), income = moduleOn("income"), balance = moduleOn("balance");
      const vis = (list) => S[list].filter((x) => !x.hidden);
      const mods = MODULES.map(([k, l, desc]) => `<label class="chk mod-row"><input type="checkbox" data-act="module" data-v="${k}"${moduleOn(k) ? " checked" : ""}><span><b>${l}</b><span class="small">${desc}</span></span></label>`).join("");
      const moveBtns = (list, x, i, n) => `<span class="set-move">
          <button class="icon-btn" data-act="setupMove" data-list="${list}" data-id="${esc(x.id)}" data-v="-1" aria-label="Feljebb"${i === 0 ? " disabled" : ""}>${icon("up", "icon icon-sm")}</button>
          <button class="icon-btn" data-act="setupMove" data-list="${list}" data-id="${esc(x.id)}" data-v="1" aria-label="Lejjebb"${i === n - 1 ? " disabled" : ""}>${icon("down", "icon icon-sm")}</button></span>`;
      const hideBtn = (list, x) => `<button class="icon-btn" data-act="setupHide" data-list="${list}" data-id="${esc(x.id)}" aria-label="Megszüntetés">${icon("trash", "icon icon-sm")}</button>`;
      const name = (list, x, ph) => `<input class="field-input" maxlength="40" data-setup="${list}|${esc(x.id)}|label" value="${esc(x.label)}" placeholder="${esc(ph)}" aria-label="Név">`;
      const color = (list, x) => `<select class="field-input" data-setup="${list}|${esc(x.id)}|color" aria-label="Szín" style="border-left:6px solid var(--c-${x.color})">${opt(x.color)}</select>`;
      const flag = (list, x, f, l) => `<label class="chk"><input type="checkbox" data-act="setupFlag" data-list="${list}" data-id="${esc(x.id)}" data-v="${f}"${x[f] ? " checked" : ""}> ${l}</label>`;
      const add = (list, l) => vis(list).length < SETUP_MAX[list] ? `<button class="link" data-act="setupAdd" data-list="${list}" style="margin-top:8px">+ ${l}</button>` : `<p class="small" style="margin:8px 0 0">Legfeljebb ${SETUP_MAX[list]} lehet.</p>`;

      const bIcon = Object.fromEntries(blocksAll().map((b) => [b.k, b.icon]));
      const blocks = vis("blocks").map((x, i, a) => `<div class="set-row">
          ${moveBtns("blocks", x, i, a.length)}${name("blocks", x, "az ág neve")}${color("blocks", x)}
          ${flag("blocks", x, "watch", "Áttekintésben")}${hideBtn("blocks", x)}
          ${!wheels ? "" : `<div class="set-flags"><label class="set-kind">Ikon <span style="color:var(--c-${x.color})">${icon(bIcon[x.id], "icon icon-sm")}</span><select class="field-input" data-setup="blocks|${esc(x.id)}|icon">${BLOCK_ICONS.map(([v, l]) => `<option value="${v}"${bIcon[x.id] === v ? " selected" : ""}>${l}</option>`).join("")}</select></label></div>`}</div>`).join("");
      const areas = vis("areas").map((x, i, a) => `<div class="set-row set-area">
          ${moveBtns("areas", x, i, a.length)}${name("areas", x, "a terület neve")}${color("areas", x)}
          ${areaKind(x) !== "routine" ? `<span class="small">nincs heti cél</span>` : `<label class="set-target"><input type="number" min="0" max="7" class="field-input font-data" data-plan-target="${esc(x.id)}" value="${p.targets[x.id] ?? 0}" aria-label="Heti cél (nap)"><span>nap / hét</span></label>`}
          ${hideBtn("areas", x)}
          <div class="set-flags"><label class="set-kind">Fajta<select class="field-input" data-area-kind="${esc(x.id)}">${AREA_KINDS.map(([v, l]) => `<option value="${v}"${areaKind(x) === v ? " selected" : ""}>${l}</option>`).join("")}</select></label>${flag("areas", x, "social", "társas")}${flag("areas", x, "recharge", "feltöltődés")}</div>
          <details class="set-more"><summary class="small">Részletek${x.why || x.counts || (areaKind(x) === "routine" && x.cue) ? " ✓" : ""}</summary>
            ${[...(areaKind(x) === "routine" ? [["cue", "Horgony: mikor, milyen helyzetben csinálod? (a heti terv fölött látszik)", "pl. munka után, hazaérés előtt"]] : []), ["why", "Miért fontos? (a negyedéves felülvizsgálatnál látod)", "pl. ettől van energiám a többihez"], ["counts", "Mi számít érdemi időnek? (a heti kiértékelésben, halványan)", "pl. legalább egy összefüggő óra"]].map(([f, l, ph]) =>
              `<label class="lbl">${l}<input class="field-input" maxlength="${f === "cue" ? 80 : 160}" data-setup="areas|${esc(x.id)}|${f}" value="${esc(x[f] || "")}" placeholder="${ph}"></label>`).join("")}</details></div>`).join("");
      const sources = vis("incomeSources").map((x) => `<div class="set-row set-simple">${name("incomeSources", x, "a forrás neve")}${hideBtn("incomeSources", x)}</div>`).join("");
      const rels = vis("relations").map((x) => `<div class="set-row set-rel">
          ${name("relations", x, "pl. Új barátok")}
          <input class="field-input" maxlength="120" data-setup="relations|${esc(x.id)}|desc" value="${esc(x.desc || "")}" placeholder="tettem valamit, ami közelebb visz…" aria-label="Leírás">
          ${hideBtn("relations", x)}</div>`).join("");
      const rests = vis("rests").map((x, i, a) => { const role = ROLE_ICON[x.role] ? x.role : "neutral"; return `<div class="set-row">
          ${moveBtns("rests", x, i, a.length)}${name("rests", x, "pl. Feltöltődtem")}
          <select class="field-input" data-setup="rests|${esc(x.id)}|color" aria-label="Szín" style="border-left:6px solid var(--c-${x.color})">${REST_COLORS.map(([v, l]) => `<option value="${v}"${x.color === v ? " selected" : ""}>${l}</option>`).join("")}</select>
          <select class="field-input" data-setup="rests|${esc(x.id)}|role" aria-label="Szerep">${REST_ROLES.map(([v, l]) => `<option value="${v}"${role === v ? " selected" : ""}>${l}</option>`).join("")}</select>
          ${hideBtn("rests", x)}
          ${role === "warn" ? `<div class="set-flags"><label class="set-kind">Mit jelez?<select class="field-input" data-setup="rests|${esc(x.id)}|warnKind">${WARN_KINDS.map(([v, l]) => `<option value="${v}"${(x.warnKind || "") === v ? " selected" : ""}>${l}</option>`).join("")}</select></label></div>` : ""}</div>`; }).join("");
      const tooks = vis("tooks").map((x, i, a) => `<div class="set-row set-took">${moveBtns("tooks", x, i, a.length)}${name("tooks", x, "pl. telefonozás")}${hideBtn("tooks", x)}</div>`).join("");
      const hidden =[["blocks", "Ág"], ["areas", "Terület"], ["incomeSources", "Bevételi forrás"], ["relations", "Kapcsolat"], ["rests", "Napi állapot"], ["tooks", "„Mi vitte el?” válasz"]]
        .filter(([list]) => (list !== "incomeSources" || income) && (list !== "relations" || balance))
        .flatMap(([list, l]) => S[list].filter((x) => x.hidden).map((x) => `<div class="between"><span>${l}: ${esc(x.label || "(név nélkül)")}</span>
          <button class="link" data-act="setupShow" data-list="${list}" data-id="${esc(x.id)}">Visszaállítás</button></div>`)).join("");

      return `<div class="stack">
        ${state.setup ? "" : card(`<p class="desc" style="margin:0">Most a kezdőnevek látszanak. Amint itt bármit átírsz, a saját neveid lépnek a helyükre.</p>`, null, 'style="background:var(--c-gold-tint);border-color:var(--c-gold)"')}
        ${card(eyebrow("Ágak a telefonon", "green") + `<p class="desc">A telefonos jegyzet blokkjai. Az „Áttekintésben” jelölésűek az Áttekintés fülön is látszanak, és a heti anyag szól, ha hetek óta nem nyúltál hozzájuk.${wheels ? " Az ikon a teendő-keréken segít, hogy melyik név melyik szelethez tartozik." : ""} A változás a telefonon a következő megnyitáskor jelenik meg.</p>
          <div class="stack tight">${blocks}</div>${add("blocks", "Új ág")}`, "green")}
        ${card(eyebrow("Területek — amikre időt fordítasz", "purple") + `<p class="desc">A napi kártyán ezeket jelölöd: a „rutin” és a „csak gyűjt” a „Rutinok”, a „nyitva tartott” a „Nyitott irányok” alatt van. A heti cél a mostani héttől érvényes (ugyanaz, mint a Heti fülön). Fajták: „rutin” = van heti célja${wheels ? ", és szelet a keréken" : ""}; „nyitva tartott” = nincs célja, ${wheels ? "a kerék alatt csak az látszik, volt-e a héten, és " : ""}ha hetek óta érintetlen, a heti kiértékelés rákérdez; „csak gyűjt” = nincs célja és jelzése, a heti anyagban „N nap”. „Társas”: a heti tervben megadhatod a társas napjaidat, a heti anyag külön számolja (egy lehet). „Feltöltődés”: ide számít a „feltöltő” napi állapot is (egy lehet); bekapcsoláskor a rutin nyitva tartottra vált, de visszaállítható.</p>
          <div class="stack tight">${areas}</div>${add("areas", "Új terület")}`, "purple")}
        ${card(eyebrow("Napi állapot", "gold") + `<p class="desc">A napi kártya utolsó előtti kérdése: milyen volt a nap. Szerep: „feltöltő” = a feltöltődés területbe is számít, és aznap zöldes a háttér; „figyelmeztető” = ha egy héten (a figyelmeztetőket együtt számolva) legalább 3 nap ilyen, a heti kiértékelés rákérdez; „semleges” = csak gyűjt. A figyelmeztetőnél megadható, mit jelez: túlterhelésnél azt kérdezi, mit engednél el, elkerülésnél azt, mi lenne egy kicsi első lépés. A régi napok nem változnak: egy átnevezett állapot a régi napokon is az új nevével látszik.</p>
          <div class="stack tight">${rests}</div>${add("rests", "Új állapot")}`, "gold")}
        ${card(eyebrow("Mi vitte el?", "blue") + `<p class="desc">A napi kártya kérdésének válaszai, ha a nap nem (vagy csak részben) ment a terv szerint. A heti kiértékelés végén a leggyakoribból készül a ha–akkor terv „Ha” javaslata. Egy átnevezett válasz a régi napokon is az új nevével látszik, ezért ha mást jelent, inkább újat vegyél fel.</p>
          <div class="stack tight">${tooks}</div>${add("tooks", "Új válasz")}`, "blue")}
        ${card(eyebrow("Modulok", "green") + `<p class="desc">Külön ki- és bekapcsolható részek. Ami ki van kapcsolva, az sehol nem látszik, de az adata megmarad, és visszakapcsolva ott folytatódik, ahol abbamaradt.</p>
          <div class="stack tight">${mods}</div>`, "green")}
        ${!income ? "" : card(eyebrow("Bevétel", "gold") + `<p class="desc">A havi bevétel ezekből a forrásokból adódik össze (Utak fül). Egy megszüntetett forrás ebben a hónapban beírt összege megmarad.</p>
          <div class="stack tight">${sources || `<div class="empty">Nincs bevételi forrás.</div>`}</div>${add("incomeSources", "Új forrás")}
          <div class="kicker" style="margin-top:18px">Küszöbök (havi nettó)</div><div class="grid4">
            ${[["min", "Minimum"], ["midLow", "Köztes sáv alja"], ["midHigh", "Köztes sáv teteje"], ["big", "Nagy cél"]].map(([k, l]) =>
              `<label class="lbl">${l} (Ft)<input type="text" inputmode="numeric" class="field-input font-data" data-money="thresholds.${k}" value="${fmtThousands(T()[k])}" placeholder="0"></label>`).join("")}
          </div>`, "gold")}
        ${!balance ? "" : card(eyebrow("Kapcsolatok", "purple") + `<p class="desc">Nem emberek, hanem irányok: milyen kapcsolat felé teszel lépéseket (pl. társ, üzlettárs, új barátok). A napi kártyán (vagy hetente az Egyensúly fülön) jelölöd, tettél-e valamit felé. Ha nincs egy sem, a kártya nem jelenik meg.</p>
          <div class="stack tight">${rels || `<div class="empty">Nincs követett kapcsolat.</div>`}</div>${add("relations", "Új kapcsolat")}`, "purple")}
        ${hidden ? card(eyebrow("Megszüntetett elemek", "gold") + `<p class="desc">A régi adatuk megvan, csak nem látszanak. Visszaállítva ugyanott folytatódnak.</p><div class="stack tight">${hidden}</div>`) : ""}
      </div>`;
    },

    balance(D) {
      const health = state.health.items.map((it) => `
        <div class="tile" style="--c:var(--c-red);--t:var(--c-red-tint);--x:var(--c-red-text)">
          <div class="between top"><div class="tile-text">${esc(it.label)}</div><button class="icon-btn" data-act="healthDel" data-id="${it.id}" aria-label="Törlés">${icon("trash", "icon icon-sm")}</button></div>
          <div class="between tile-foot"><span class="small">${it.lastAddressed ? `Utoljára foglalkoztál vele: ${fmtDate(it.lastAddressed)} (${daysSince(it.lastAddressed)} napja)` : "Még nincs jelölve, hogy foglalkoztál vele"}</span>
          <button class="chip" data-act="healthDone" data-id="${it.id}">Most foglalkoztam vele</button></div>
        </div>`).join("");
      const presence = state.presence.items.map((it) => `
        <div class="tile row" style="--c:var(--c-blue);--t:var(--c-blue-tint);--x:var(--c-blue-text)">
          <span class="bullet"></span><div class="tile-text">${esc(it.label)}</div>
          <button class="icon-btn" data-act="presDel" data-id="${it.id}" aria-label="Törlés">${icon("trash", "icon icon-sm")}</button>
        </div>`).join("");
      const rels = relationsList();
      const rel = rels.map((x) => {
        const on = !!D.relWeek[x.id], last = relationLast(x.id);
        const since = last ? `utolsó lépés: ${last >= weekKey() ? "ezen a héten" : `${daysSince(last)} napja`}` : `még nem volt jelölt lépés (${daysSince(relationStart(x))} napja követed)`;
        return `<button class="relbtn${on ? " on" : ""}" data-act="rel" data-v="${esc(x.id)}"><span class="radio">${on ? icon("check", "icon icon-sm") : ""}</span><span>${esc(x.desc ? `${x.label} — ${x.desc}` : x.label)}<span class="small rel-since">${since}</span></span></button>`;
      }).join("");
      return `<div class="stack">
        ${card(eyebrow(icon("heart", "icon icon-sm") + " Test & egészség", "red") + `<p class="desc">Nem ütemezett feladatok — csak addig maradnak itt, amíg foglalkozol velük. Nincs határidő, csak nyitva-tartás.</p>
          <div class="stack tight">${health || `<div class="empty">Még nincs terület.</div>`}</div>${addRow("health", "új terület hozzáadása…", "red")}`, "red")}
        ${card(eyebrow(icon("sun", "icon icon-sm") + " Jelenlét & élmény", "blue") + `<p class="desc">Ezeket nem lehet ütemezni vagy kipipálni — csak szem előtt kell tartani. Nincs „kész” állapotuk.</p>
          <div class="stack tight">${presence || `<div class="empty">Még nincs elv.</div>`}</div>${addRow("presence", "új elv/emlékeztető hozzáadása…", "blue")}`, "blue")}
        ${rels.length ? card(eyebrow(icon("users", "icon icon-sm") + " Kapcsolatok — környezet-alakítás", "purple") + `<p class="desc">Nem a végeredmény (lesz-e kapcsolat), hanem a bemenet trackelhető: tettél-e valamit, ami olyan körbe visz, ahol nagyobb eséllyel találod meg, akit keresel.</p>
          <div class="kicker">Ezen a héten</div><div class="stack tight">${rel}</div>
          <div class="small" style="margin-top:12px">Ha egy irány felé ${Math.max(1, Number(state.alerts.relDays) || 1)} napja nem volt lépés, a heti kiértékelés rákérdez. Minden lépés újraindítja a számlálót. A napi kártyán is jelölheted, a „Nyitott irányok” alatt.</div>`, "purple") : ""}
      </div>`;
    },

    ideas() {
      const st = [["parkolva", "Parkolva"], ["kovetem", "Követem"], ["elengedve", "Elengedve"]];
      const list = state.ideas.length ? state.ideas.map((i) => `
        <div class="tile" style="--c:var(--c-gold);--t:var(--c-gold-tint);--x:var(--ink)">
          <div class="between top"><div class="tile-text">${esc(i.text)}</div><button class="icon-btn" data-act="ideaDel" data-id="${i.id}" aria-label="Törlés">${icon("trash", "icon icon-sm")}</button></div>
          <div class="between tile-foot"><span class="small font-data">${fmtDate(i.date)}</span>
          <div class="pills">${st.map(([v, l]) => `<button class="pill${i.status === v ? " on" : ""}" data-act="ideaStatus" data-id="${i.id}" data-v="${v}">${l}</button>`).join("")}</div></div>
        </div>`).join("") : `<div class="empty">Még nincs rögzített ötlet.</div>`;
      return `<div class="stack">${card(eyebrow(icon("bulb", "icon icon-sm") + " Ötletláda — parkoló", "gold") + `<p class="desc">Ide kerül minden mellékirányú ötlet, amit még nem kell eldönteni — csak rögzíteni, dátummal. Később, elég adat vagy tapasztalat birtokában visszanézhető és értékelhető. Ez a védelmi funkció az irányváltogatós minta ellen: az impulzus ne azonnal új irányba vigyen, hanem ide, parkolóba.</p>
        ${addRow("idea", "új ötlet rögzítése…", "gold")}<div class="stack tight" style="margin-top:16px">${list}</div>`, "gold")}</div>`;
    },

    notes() {
      const all = [...items.values()];
      const bad = all.filter((i) => i.error).length;
      const cols = blocksList().map((b) => {
        const live = all.filter((i) => !i.error && !i.deleted && i.block === b.k);
        const key = (i) => i.order ?? -i.updatedAt; // ugyanaz a sorrend, mint a telefonon
        const open = live.filter((i) => !i.done && !i.later).sort((x, y) => key(x) - key(y));
        const later = live.filter((i) => !i.done && i.later).sort((x, y) => key(x) - key(y)); // „Kilátásban”: halványan, alul
        const done = live.filter((i) => i.done).sort((x, y) => y.updatedAt - x.updatedAt);
        const row = (i) => {
          const lt = !i.done && i.later;
          return `<div class="note-row${i.done ? " done" : ""}${lt ? " later" : ""}"><span class="box">${i.done ? icon("check", "icon icon-sm") : ""}</span><span class="note-t">${esc(i.text)}${lt && i.note ? `<span class="note-n">${esc(i.note)}</span>` : ""}</span>${lt ? `<svg viewBox="0 0 24 24" class="icon icon-sm note-sprout" aria-label="Kilátásban">${ICONS.sprout}</svg>` : ""}<time class="font-data">${fmtStamp(i.updatedAt)}</time></div>`;
        };
        return `<div class="block" id="blk-${b.k}" style="--c:var(--c-${b.c});--t:var(--c-${b.c}-tint)">
          <div class="block-h"><span>${esc(b.label)}</span><span class="font-data">${open.length} nyitott${later.length ? ` · ${later.length} kilátásban` : ""}</span></div>
          <div class="block-b">${open.length ? open.map(row).join("") : `<div class="empty">Nincs nyitott tétel.</div>`}${later.map(row).join("")}${jegyzetDone ? done.map(row).join("") : ""}</div>
        </div>`;
      }).join("");
      return `<div class="stack">
        ${!moduleOn("wheels") ? "" : `<div>${eyebrow("Teendő-kerék — mennyi van nyitva")}<div class="card wheel-card">${loadWheelSvg()}
          <p class="wheel-note">Itt fordított a logika: minél kisebb a szelet, annál jobb. Három fokozat van: rendben, figyelj, sok. A nyitott tételek mennyiségéből adódik, és egy fokkal rosszabb, ha egy hete egyikhez sem nyúltál.</p></div></div>`}
        <p class="desc">A telefonos lista tételei, visszafejtve. Itt csak olvashatók — szerkeszteni a telefonon lehet. Élőben frissül.</p>
        <label class="chk"><input type="checkbox" data-act="toggleDone" ${jegyzetDone ? "checked" : ""}> Kész tételek mutatása</label>
        ${bad ? `<p class="bad">${bad} tételt nem sikerült visszafejteni.</p>` : ""}
        ${cols}
      </div>`;
    },
  };

  function render() {
    if (!state) return;
    const active = document.activeElement;
    const focusKey = active && (active.dataset.field || active.dataset.addInput || active.dataset.wish || active.dataset.money || active.dataset.wp || active.dataset.auto || active.dataset.setup || active.dataset.planTarget || active.dataset.ob || active.dataset.obDay || active.dataset.closing);
    const pos = focusKey && active.selectionStart;
    // Új fiók: a fülek helyett a bevezetés (heti anyag addig nem készül).
    const ob = needsOnboarding();
    $("#tabs").hidden = ob;
    if (ob) {
      document.body.style.backgroundColor = "";
      $("#tabs").innerHTML = "";
      $("#view").innerHTML = onboardHtml();
    } else {
      if (ensureReports()) scheduleSave();
      const latest = latestReport();
      if (tab === "weekly" && latest && state.reportSeen !== latest.week && (!reportWeek || reportWeek === latest.week)) { state.reportSeen = latest.week; scheduleSave(); }
      const D = derived();
      const bg = D.restToday ? ROLE_BG[restOf(D.restToday).role] : "";
      document.body.style.backgroundColor = bg;
      const tabs = TABS.filter((t) => !t.mod || moduleOn(t.mod));
      if (!tabs.some((t) => t.k === tab)) tab = "overview"; // közben kikapcsolt modul füle
      $("#tabs").style.setProperty("--cols", Math.ceil(tabs.length / 2));
      $("#tabs").innerHTML = tabs.map((t) => `<button class="tab-btn${tab === t.k ? " active" : ""}" data-act="go" data-v="${t.k}">${icon(t.icon, "icon icon-sm")} ${t.label}</button>`).join("");
      { const tb = $("#tabs"), a = tb.querySelector(".active"); // telefonon az aktív fül legyen látható
        if (a && tb.scrollWidth > tb.clientWidth) tb.scrollLeft = a.offsetLeft - (tb.clientWidth - a.offsetWidth) / 2; }
      $("#view").innerHTML = VIEWS[tab](D);
    }
    if (focusKey) {
      const n = $(`[data-field="${focusKey}"],[data-add-input="${focusKey}"],[data-wish="${focusKey}"],[data-money="${focusKey}"],[data-wp="${focusKey}"],[data-auto="${focusKey}"],[data-setup="${focusKey}"],[data-plan-target="${focusKey}"],[data-ob="${focusKey}"],[data-ob-day="${focusKey}"],[data-closing="${focusKey}"]`);
      if (n) { n.focus(); try { n.setSelectionRange(pos, pos); } catch {} }
    }
    renderTiming();
  }
  function renderTiming() {
    const p = [];
    if (timing.unlock) p.push("Feloldás: " + timing.unlock);
    if (timing.state) p.push("Állapot: " + timing.state);
    if (timing.items) p.push("Jegyzet: " + timing.items);
    $("#timing").textContent = p.join(" · ");
  }

  // ---------- események (egy helyen, delegálva) ----------
  function addTo(list, text) {
    const v = text.trim();
    if (!v) return;
    if (list === "wish") Wish.add(v);
    else mutate((s) => {
      if (list === "health") s.health.items.push({ id: newId(), label: v, lastAddressed: null });
      if (list === "presence") s.presence.items.push({ id: newId(), label: v });
      if (list === "idea") s.ideas.unshift({ id: newId(), text: v, date: todayStr(), status: "parkolva" });
    });
    const n = $(`[data-add-input="${list}"]`); if (n) n.focus();
  }

  // Napi kártya a laptopon: egy koppintás egy választ állít (vagy újra koppintva töröl).
  // Az időbélyeg alapján fésüljük össze a telefonos bejegyzéssel.
  const MULTI = ["took", "areas", "steps", "cost"];
  function setCheck(f, raw) {
    const day = logDay === addDays(todayStr(), -1) ? logDay : todayStr();
    const cur = checkin(day)[f];
    const v = f === "energy" ? Number(raw) : raw;
    const val = MULTI.includes(f)
      ? ((cur || []).includes(v) ? cur.filter((x) => x !== v) : [...(cur || []), v])
      : cur === v ? null : v;
    mutate((s) => {
      const c = s.checkins[day] || (s.checkins[day] = { at: {} });
      c[f] = val;
      c.at = { ...(c.at || {}), [f]: Date.now() };
      if (f === "rest") { if (val) s.restLogs[day] = val; else delete s.restLogs[day]; } // a régi napló is kövesse
    });
    mirrorDays([day]);
  }
  // Horgonymondat a laptopon: gépelés közben nem rajzolunk újra (a mentés így is megy).
  function setAnchor(day, raw) {
    const val = String(raw).trim() ? String(raw).slice(0, 300) : null;
    mutate((s) => {
      const c = s.checkins[day] || (s.checkins[day] = { at: {} });
      c.anchor = val;
      c.at = { ...(c.at || {}), anchor: Date.now() };
    }, false);
    mirrorDays([day]);
  }
  // A tervváltozatok egy adott hétfőtől (ha onnan még nincs, a korábbiból készül egy). A `plans` dátum
  // szerint rendezett; vasárnaptól lehet benne jövő heti változat is (a heti kiértékelés válaszaiból).
  function plansFrom(s, monday) {
    if (!s.plans.some((p) => p.from === monday)) {
      s.plans.push({ ...clone(planFor(monday)), from: monday });
      s.plans.sort((a, b) => (a.from < b.from ? -1 : 1));
    }
    return s.plans.filter((p) => p.from >= monday);
  }
  // A terv módosítása ettől a héttől érvényes, és minden későbbi változatra is.
  function editPlan(fn, rerender = true) {
    mutate((s) => plansFrom(s, weekKey()).forEach(fn), rerender);
  }

  // ---------- Személyre szabás: a nevek szerkesztése ----------
  // Új fióknál (setup = null) az első módosítás a kezdőnevekből készít saját példányt.
  // Minden változás a telefonra is megy (sched/config).
  function editSetup(fn, rerender = true) {
    let ok = true;
    mutate((s) => {
      if (!s.setup) s.setup = { v: 2, ...clone(NEUTRAL_SETUP), doneAt: null };
      if (!s.setup.modules && !s.setup.doneAt) { // a régi, 7 lépéses bevezetésnél félbehagyott fiók: ő is új
        s.setup.step = obStep();
        s.setup.modules = { ...NEUTRAL_SETUP.modules };
      }
      if (!s.setup.rests) s.setup.rests = clone(DEFAULT_RESTS); // a napi állapotok az első módosításkor kerülnek a fiók adatába
      if (!s.setup.tooks) s.setup.tooks = clone(DEFAULT_TOOKS); // ugyanígy a „Mi vitte el?” válaszai
      ok = fn(s.setup, s) !== false;
    }, rerender);
    mirrorSched();
    return ok;
  }
  // Egy modul ki-be kapcsolása. Meglévő fióknál az első kapcsoláskor kerül be a mező (addig a hiánya = minden be).
  function setModule(k, on) {
    const m = MODULES.find(([x]) => x === k);
    if (!m) return render();
    const now = Object.fromEntries(MODULES.map(([x]) => [x, moduleOn(x)]));
    editSetup((su) => { su.modules = { ...now, [k]: !!on }; });
    flash(on ? m[3] : `Kikapcsolva: ${m[1]}. Az adatai megmaradnak.`, 4000);
  }
  const visibleOf = (st, list) => st[list].filter((x) => !x.hidden);
  const isRoutine = (x) => areaKind(x) === "routine";
  const wheelCount = (st) => st.areas.filter((x) => !x.hidden && isRoutine(x)).length;
  function setupAdd(list) {
    const st = SETUP();
    if (visibleOf(st, list).length >= SETUP_MAX[list]) return flash(`Legfeljebb ${SETUP_MAX[list]} lehet.`);
    if (list === "areas" && wheelCount(st) >= SETUP_MAX.wheel) return flash(`Heti céllal legfeljebb ${SETUP_MAX.wheel} terület lehet. Egy meglévőt állíts „nyitva tartott”-ra vagy „csak gyűjt”-re, vagy szüntesd meg.`, 5000);
    const id = newId();
    const used = new Set(visibleOf(st, list).map((x) => x.color));
    const color = (COLORS.find(([c]) => !used.has(c)) || COLORS[0])[0];
    editSetup((su, s) => {
      if (list === "blocks") su.blocks.push({ id, label: "", color });
      if (list === "areas") { su.areas.push({ id, label: "", color, target: 1, since: todayStr() }); plansFrom(s, weekKey()).forEach((p) => { p.targets[id] = 1; }); }
      if (list === "incomeSources") su.incomeSources.push({ id, label: "" });
      if (list === "relations") su.relations.push({ id, label: "", desc: "", since: todayStr() });
      if (list === "rests") su.rests.push({ id, label: "", color, role: "neutral" });
      if (list === "tooks") su.tooks.push({ id, label: "" });
    });
    const n = $(`[data-setup="${list}|${id}|label"]`); if (n) n.focus();
  }
  function setupHide(list, id) {
    const st = SETUP(), x = st[list].find((y) => y.id === id);
    if (!x) return;
    if (list === "blocks" && visibleOf(st, "blocks").length <= 1) return flash("Legalább egy ág kell a telefonra.");
    if (list === "areas" && isRoutine(x) && wheelCount(st) <= 1) return flash("Legalább egy rutin terület kell (heti céllal).");
    if (list === "rests" && visibleOf(st, "rests").length <= 2) return flash("Legalább két napi állapot kell.");
    if (list === "tooks" && visibleOf(st, "tooks").length <= 2) return flash("Legalább két válasz kell.");
    const what = { blocks: "ágat", areas: "területet", incomeSources: "bevételi forrást", relations: "kapcsolatot", rests: "napi állapotot", tooks: "választ" }[list];
    if (!confirm(`Megszünteted ezt a(z) ${what}: „${x.label || "(név nélkül)"}”? Nem törlődik: a régi adat megmarad, és a Személyre szabás fül alján visszaállítható.`)) return;
    editSetup((su) => { su[list].find((y) => y.id === id).hidden = true; });
  }
  function setupShow(list, id) {
    const st = SETUP(), x = st[list].find((y) => y.id === id);
    if (!x) return;
    if (visibleOf(st, list).length >= SETUP_MAX[list]) return flash(`Legfeljebb ${SETUP_MAX[list]} lehet: előbb szüntess meg egy másikat.`, 4000);
    if (list === "areas" && isRoutine(x) && wheelCount(st) >= SETUP_MAX.wheel) return flash(`Heti céllal legfeljebb ${SETUP_MAX.wheel} terület lehet.`, 4000);
    editSetup((su) => {
      const y = su[list].find((z) => z.id === id);
      delete y.hidden;
      // A „társas” és a „feltöltődés” csak egy területen lehet: ha közben máshol már be van állítva, itt lekapcsoljuk.
      if (list === "areas") ["social", "recharge"].forEach((f) => { if (y[f] && su.areas.some((z) => z !== y && !z.hidden && z[f])) delete y[f]; });
    });
  }
  // Fel/le: a látható szomszédjával cserél helyet (a megszüntetettek a helyükön maradnak).
  function setupMove(list, id, dir) {
    editSetup((su) => {
      const arr = su[list], i = arr.findIndex((x) => x.id === id);
      let j = i + dir;
      while (j >= 0 && j < arr.length && arr[j].hidden) j += dir;
      if (i < 0 || j < 0 || j >= arr.length) return;
      [arr[i], arr[j]] = [arr[j], arr[i]];
    });
  }
  function setupFlag(list, id, f, on) {
    const st = SETUP(), x = st[list].find((y) => y.id === id);
    if (!x) return render();
    // A feltöltődésnek nem számcél való: bekapcsoláskor a rutin nyitva tartott lesz (a Fajta alatt visszaállítható).
    const toOpen = list === "areas" && f === "recharge" && on && isRoutine(x) && wheelCount(st) > 1;
    editSetup((su, s) => {
      const arr = su[list];
      if (on && (f === "social" || f === "recharge")) arr.forEach((y) => { delete y[f]; });
      const y = arr.find((z) => z.id === id);
      if (on) y[f] = true; else delete y[f];
      if (toOpen) applyKind(s, y, "open");
    });
    if (toOpen) flash("Nyitva tartott lett, heti cél nélkül. A „Fajta” alatt visszaállíthatod.", 5000);
  }
  // Egy terület fajtája. A heti anyag „n / cél” sora attól függ, van-e a területnek célja, ezért a célt a
  // mostani héttől (és minden későbbi változatból) törölni kell; rutinná visszaváltva 1-gyel indul.
  // A korábbi hetek tervéhez és a lezárt anyagokhoz nem nyúlunk.
  function applyKind(s, area, kind) {
    delete area.open; delete area.collect;
    if (kind !== "routine") area[kind] = true;
    plansFrom(s, weekKey()).forEach((p) => {
      p.targets = { ...p.targets };
      if (kind === "routine") p.targets[area.id] = 1; else delete p.targets[area.id];
    });
  }
  function setAreaKind(id, kind) {
    const st = SETUP(), x = st.areas.find((y) => y.id === id);
    if (!x || areaKind(x) === kind || !AREA_KINDS.some(([v]) => v === kind)) return render();
    if (kind === "routine" && wheelCount(st) >= SETUP_MAX.wheel) { flash(`Heti céllal legfeljebb ${SETUP_MAX.wheel} terület lehet.`, 4000); return render(); }
    if (isRoutine(x) && wheelCount(st) <= 1) { flash("Legalább egy rutin terület kell (heti céllal).", 4000); return render(); }
    editSetup((su, s) => applyKind(s, su.areas.find((y) => y.id === id), kind));
  }
  // ---------- bevezetés (új fiók, amíg setup.doneAt üres) ----------
  // A fülek helyett 5 lépés. A válaszok azonnal a fiók adatába kerülnek (setup, heti terv), a lépés
  // száma is (setup.step), így félbehagyva ott folytatódik, ahol abbamaradt. Egyszerű marad: a
  // területeknél csak név, heti cél, „miért” és „társas”; a többi jelölő és a színek a Személyre szabás
  // fülön. A bevétel és a kapcsolatok a modul bekapcsolásakor, ugyanott állíthatók be.
  const OB_STEPS = 5;
  const OB_LIMIT = { blocks: [2, 5], areas: [2, 4] };
  const OB_OLD_STEP = { 4: 4, 5: 4, 6: 4, 7: 5 }; // a régi, 7 lépéses bevezetés lépései (akkor még nem volt modules)
  const OB_AUTO = "ob-heti-tervezes"; // a 4. lépés jelölője: vasárnap reggel „Heti tervezés” a telefonon
  const needsOnboarding = () => !!state && (!state.setup || !state.setup.doneAt);
  function obStep() {
    const su = state.setup, n = Number(su && su.step) || 1;
    return Math.min(OB_STEPS, Math.max(1, su && !su.modules ? OB_OLD_STEP[n] || n : n));
  }

  function onboardHtml() {
    const step = obStep(), S = SETUP(), p = planFor(todayStr());
    const vis = (list) => S[list].filter((x) => !x.hidden);
    // A területek üresen indulnak, ezért ott mindegyik törölhető; a darabszámot a „Tovább” ellenőrzi.
    const del = (list, x) => list === "areas" || vis(list).length > OB_LIMIT[list][0]
      ? `<button class="icon-btn" data-act="obDel" data-list="${list}" data-id="${esc(x.id)}" aria-label="Törlés">${icon("trash", "icon icon-sm")}</button>` : `<span></span>`;
    const name = (list, x, ph) => `<input class="field-input" maxlength="40" data-ob="${list}|${esc(x.id)}|label" value="${esc(x.label)}" placeholder="${esc(ph)}" aria-label="Név">`;
    const add = (list, l) => vis(list).length < OB_LIMIT[list][1] ? `<button class="link" data-act="obAdd" data-list="${list}" style="margin-top:10px">+ ${l}</button>` : "";
    const box = (h, desc, body) => `<h2 class="font-display ob-h">${h}</h2>${desc ? `<p class="ob-desc">${desc}</p>` : ""}${body}`;
    let body = "";
    if (step === 1) body = box("Üdv a Hídban", "", `<div class="ob-text">
        <p>A Híd két felület, egy közös, titkosított adattal:</p>
        <ul><li><b>A telefon</b> a gyors rögzítésre való: teendők ágak szerint, és a napi kártya a nap végén.</li>
          <li><b>Ez a gép</b> (Kiértékelő) a kiértékelésre: hová ment az időd, merre haladsz. Minden vasárnap megnyílik a heti kiértékelés: néhány kérdés, és a végén egy rövid <b>zárólépés</b>, ahol a következő hétre választhatsz egy fókuszt és egy „ha–akkor” tervet.</li></ul>
        <p><b>A bemenetet méri, nem a végeredményt:</b> azt, hogy tettél-e valamit az irányodba, nem azt, hogy elérted-e már.</p>
        <p><b>Nincs határidő és nincs lemaradás.</b> A terv hetente átírható, egyes dolgok csak nyitva vannak tartva.</p>
        <p><b>Ötletparkoló:</b> ha közben új irány jut eszedbe, ott rögzíted, és nem kell azonnal belevágnod.</p>
        <p><b>Egyszerűen indul.</b> Négy további rész van, egyelőre kikapcsolva: Ki vagyok, Bevétel, Egyensúly, Kerekek. Ezeket te kapcsolod be, amikor szeretnéd (érdemes 4–8 hetet várni vele): Személyre szabás fül → Modulok.</p>
        <p class="small">A következő lépésekben beállítod a saját neveidet. Mindent később is átírhatsz a Személyre szabás fülön, és ha félbehagyod, legközelebb innen folytatod.</p></div>`);
    if (step === 2) body = box("Ágak a telefonon", "A telefonos jegyzet blokkjai: ezekbe rögzíted a teendőidet, nem egy lapos listába. Kettő–öt ág. Példák: Munka, Vállalkozás, Otthon, Család, Tanulás, Bevásárlás.",
      `<div class="stack tight">${vis("blocks").map((x) => `<div class="ob-row">${name("blocks", x, "az ág neve")}${del("blocks", x)}</div>`).join("")}</div>${add("blocks", "Új ág")}`);
    if (step === 3) body = box("Területek, amikre időt fordítasz", "A napi kártyán jelölöd, mire ment érdemi idő. A heti cél: egy héten hány napon jusson rá idő. Kettő–négy terület, később bővítheted. Példák: Sport, Nyelvtanulás, Pihenés, Kreatív munka, Barátok.",
      `<div class="stack tight">${!vis("areas").length ? `<div class="empty">Még nincs terület. Vedd fel az elsőt.</div>` : vis("areas").map((x) => `<div class="ob-row ob-area">${name("areas", x, "a terület neve")}
          <label class="set-target"><input type="number" min="1" max="7" class="field-input font-data" data-ob="areas|${esc(x.id)}|target" value="${Number(x.target) || 0}" aria-label="Heti cél (nap)"><span>nap / hét</span></label>
          <button class="opt${x.social ? " on" : ""}" data-act="obSocial" data-id="${esc(x.id)}" aria-pressed="${!!x.social}" style="--c:var(--c-purple)">társas</button>
          <input class="field-input ob-why" maxlength="160" data-ob="areas|${esc(x.id)}|why" value="${esc(x.why || "")}" placeholder="Miért fontos neked? (nem kötelező)" aria-label="Miért fontos">${del("areas", x)}</div>`).join("")}</div>${add("areas", "Új terület")}
        <p class="small ob-note"><b>Társas:</b> ennél a területnél a heti tervben megadhatod a társas napjaidat, és a heti anyag külön számolja, hány alkalom volt (terven kívül is). Egy terület lehet társas, vagy egy sem.</p>`);
    if (step === 4) {
      const sa = socialArea(), auto = state.autoItems.find((a) => a.id === OB_AUTO);
      const blockOpts = blocksList().map((b) => `<option value="${esc(b.k)}"${auto && auto.block === b.k ? " selected" : ""}>${esc(b.label)}</option>`).join("");
      body = box("A heted", "Ez a heti vázad: a hét mind a hét napjára írd be, mire szánod (nem csak az estéket). Lehet „pihenő” is. Minden hét ebből indul, és a Heti fülön hetente átírható; a napi kártyán ehhez méred, terv szerint ment-e a nap.",
        `${isoDow(todayStr()) === 7 ? `<p class="small ob-note" style="margin:0 0 14px">Ma vasárnap van: ha ma végigviszed, az első terved 8 napos, a mai nap és a teljes következő hét.</p>` : ""}<div class="stack tight">${Object.entries(WEEKDAYS).map(([n, l]) => `<div class="ob-row ob-day"><span class="ob-dl">${l}</span>
            <input class="field-input" maxlength="80" data-ob-day="${n}" value="${esc(p.days[n] || "")}" placeholder="mire szánod ezt a napot?" aria-label="${l}">
            <button class="opt" data-act="obRest" data-v="${n}">pihenő</button></div>`).join("")}</div>
        ${sa ? `<div class="kicker" style="margin-top:22px">Tervezett társas napok (${esc(sa.label)})</div><div class="opts">${Object.entries(WEEKDAYS).map(([n, l]) => `<button class="opt${p.socialDays.includes(+n) ? " on" : ""}" data-act="obSocialDay" data-v="${n}" style="--c:var(--c-purple)">${l}</button>`).join("")}</div>` : ""}
        <div class="kicker" style="margin-top:22px">Heti tervezés</div>
        <label class="chk"><input type="checkbox" data-act="obAuto"${auto ? " checked" : ""}> Vasárnap reggel 8-kor kerüljön egy „Heti tervezés” tétel a telefonra</label>
        ${auto ? `<label class="lbl" style="margin-top:8px;max-width:260px">Melyik ágba?<select class="field-input" data-ob-auto>${blockOpts}</select></label>` : ""}`);
    }
    if (step === 5) {
      body = box("A telefon párosítása", "A telefon a saját, külön lista-kulcsával olvassa az ágaidat, a heti tervedet és a vásárlási listát; a többi adatodat csak ez a gép nyitja. Ezt egyszer kell beállítani.",
        `<ol class="ob-text ob-ol">
          <li>Itt lent kapcsold be: megjelenik egy QR-kód.</li>
          <li>Olvasd be a telefon kamerájával: megnyílik a Híd a telefonon.</li>
          <li>Jelentkezz be az e-mail címeddel és az <b>alap (belépési) jelszavaddal</b>: azzal, amit a Firebase e-mailjében állítottál be. Nem a titkosítási jelszó kell. A párosítás magától megtörténik, és megjelennek az ágaid.</li>
          <li>Tedd ki a Hidat a kezdőképernyőre: a telefon megmutatja, hogyan.</li></ol>
        ${shopState === "unknown" && !DEMO ? `<div class="empty">Betöltés…</div>` : shopBoxHtml()}
        <p class="small ob-note">Később is megteheted: Beállítások fül → A telefon párosítása.</p>`);
    }
    const last = step === OB_STEPS;
    return `<div class="stack"><div class="card ob">
        <div class="between ob-top"><span class="kicker" style="margin:0">Bevezetés</span><span class="font-data small">${step} / ${OB_STEPS}</span></div>
        <div class="ob-prog"><i style="width:${(step / OB_STEPS) * 100}%"></i></div>
        ${body}
        <div class="between ob-nav">${step > 1 ? `<button class="btn btn-ghost" data-act="obBack">Vissza</button>` : "<span></span>"}
          <button class="btn btn-dark" data-act="${last ? "obDone" : "obNext"}">${last ? "Kész, mehet" : "Tovább"}</button></div>
      </div></div>`;
  }
  function obGo(step) {
    const fresh = !state.setup;
    editSetup((su, s) => {
      su.step = step;
      // Az első lépés után: a „Heti tervezés” tétel alapból be van kapcsolva (a 4. lépésben kikapcsolható).
      if (fresh && !s.autoItems.some((a) => a.id === OB_AUTO)) s.autoItems.push({ id: OB_AUTO, block: su.blocks[0].id, text: "Heti tervezés", dow: 7, hour: 8 });
    });
    window.scrollTo(0, 0);
  }
  // A „Tovább” előtt: ami kitöltendő, az ki van-e töltve. Hamisat ad (és szól), ha nem.
  function obCheck(step) {
    const S = SETUP(), vis = (list) => S[list].filter((x) => !x.hidden);
    const unnamed = (list) => vis(list).some((x) => !String(x.label || "").trim());
    const need = { 2: ["blocks", "minden ágnak"], 3: ["areas", "minden területnek"] }[step];
    if (step === 3 && vis("areas").length < OB_LIMIT.areas[0]) { flash("Legalább két területet vegyél fel.", 4000); return false; }
    if (need && unnamed(need[0])) { flash(`Adj nevet ${need[1]}, vagy töröld az üreset.`, 4000); return false; }
    if (step === 3 && vis("areas").some((x) => !(Number(x.target) >= 1))) { flash("Adj minden területnek heti célt (1–7 nap).", 4000); return false; }
    if (step === 4) {
      const days = planFor(todayStr()).days, empty = Object.keys(WEEKDAYS).filter((n) => !String(days[n] || "").trim());
      if (empty.length) { flash(`Mind a hét napot töltsd ki (lehet „pihenő” is). Hiányzik: ${empty.map((n) => WEEKDAYS[n].toLowerCase()).join(", ")}.`, 5000); return false; }
    }
    return true;
  }
  function obAdd(list) {
    const S = SETUP();
    if (S[list].filter((x) => !x.hidden).length >= OB_LIMIT[list][1]) return;
    const id = newId(), used = new Set(S[list].map((x) => x.color));
    const color = (COLORS.find(([c]) => !used.has(c)) || COLORS[0])[0];
    editSetup((su) => {
      if (list === "blocks") su.blocks.push({ id, label: "", color });
      if (list === "areas") su.areas.push({ id, label: "", color, target: 1 });
    });
    const n = $(`[data-ob="${list}|${id}|label"]`); if (n) n.focus();
  }
  // A bevezetésben a törlés valódi: ezekhez még nem tartozik adat.
  function obDel(list, id) {
    if (list !== "areas" && SETUP()[list].filter((x) => !x.hidden).length <= OB_LIMIT[list][0]) return;
    editSetup((su) => { su[list] = su[list].filter((x) => x.id !== id); });
  }
  // Kész: a heti célok a területekből, a követés mától indul (vagy az első napi kártyától, ha a párosított
  // telefonon már van), és az Áttekintés nyílik. Akinek már van heti anyaga, annál a követés nem változik.
  function obDone() {
    mutate((s) => {
      const su = s.setup, bl = su.blocks.filter((b) => !b.hidden);
      const fresh = !Object.keys(s.reports).length, today = todayStr();
      const plans = plansFrom(s, weekKey()), p = plans[0];
      p.targets = Object.fromEntries(su.areas.filter((a) => !a.hidden && isRoutine(a)).map((a) => [a.id, Math.max(0, Math.min(7, Math.round(Number(a.target) || 0)))]));
      plans.slice(1).forEach((x) => { x.targets = { ...p.targets }; });
      if (fresh) {
        const start = [...new Set([...Object.keys(s.checkins), ...phoneDays.keys()])].filter((d) => d <= today && isFilled(checkin(d))).sort()[0] || today;
        const monday = weekKey(parseDay(start));
        s.trackingStart = start;
        s.relationships.startDate = start;
        s.reportSeen = null;
        s.firstWeek = start > monday ? monday : null; // csonka első hét
        s.plans = [{ ...p, from: monday }];
      }
      if (!su.modules) su.modules = { ...NEUTRAL_SETUP.modules }; // hiányzó mező = meglévő fiók lenne
      if (!bl.some((b) => b.watch)) bl[0].watch = true; // legalább egy ág látsszon az Áttekintésben
      s.autoItems.forEach((a) => { if (!bl.some((b) => b.id === a.block)) a.block = bl[0].id; });
      s.income = Object.fromEntries(Object.entries(s.income).filter(([k]) => su.incomeSources.some((x) => x.id === k)));
      delete su.step;
      su.doneAt = Date.now();
    });
    mirrorSched();
    tab = "overview"; try { localStorage.setItem(TAB_KEY, tab); } catch {}
    render(); window.scrollTo(0, 0);
    flash(firstPlanToday() ? "Kész. Az első terved a mai nappal együtt a következő hét végéig szól (Heti fül)." : "Kész. Mindent átírhatsz a Személyre szabás fülön.", 5000);
  }

  document.addEventListener("toggle", (e) => { if (e.target.classList && e.target.classList.contains("plan-ed") && e.target.isConnected) { if (e.target.classList.contains("quarter")) quarterOpen = e.target.open; else planOpen = e.target.open; }
    if (e.target.classList && e.target.classList.contains("look-more") && e.target.isConnected) lookMore = e.target.open; }, true);
  document.addEventListener("change", (e) => {
    if (e.target.dataset && "reportWeek" in e.target.dataset) { reportWeek = e.target.value; lookMore = false; render(); }
    if (state && e.target.dataset && e.target.dataset.areaKind) setAreaKind(e.target.dataset.areaKind, e.target.value);
  });

  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (!b || !state) return;
    const { act, v, id } = b.dataset;
    const byId = (arr) => arr.find((x) => x.id === id);
    switch (act) {
      case "go": tab = v; lookMore = false; try { localStorage.setItem(TAB_KEY, v); } catch {} render(); window.scrollTo(0, 0); break;
      case "spin": spinWheel(v); break;
      case "toggleDone": jegyzetDone = b.checked; render(); break;
      case "add": addTo(b.dataset.list, $(`[data-add-input="${b.dataset.list}"]`).value); break;
      case "ci": setCheck(b.dataset.f, v); break;
      case "logDay": logDay = v; render(); break;
      case "toBlock": { const n = document.getElementById("blk-" + v); if (n) n.scrollIntoView({ behavior: "smooth", block: "start" }); break; }
      case "planSocial": editPlan((p) => { const n = Number(v); p.socialDays = p.socialDays.includes(n) ? p.socialDays.filter((x) => x !== n) : [...p.socialDays, n].sort(); }); break;
      case "print": window.print(); break;
      case "module": setModule(v, b.checked); break;
      case "wpWeek": schedWeek = addDays(shownWeek(), Number(v)); render(); break;
      case "offDay": mutate((s) => {
        if (s.offDays[v]) delete s.offDays[v]; else s.offDays[v] = true;
        refreshClosed(weekKey(parseDay(v))); // lezárt hétnél utólag is, hogy a kiesés benne legyen
      }); mirrorSched(); break;
      case "look": answerLook(b.dataset.w, id, v); break;
      case "openQuarter": quarterOpen = true; tab = "weekly"; try { localStorage.setItem(TAB_KEY, tab); } catch {} render(); window.scrollTo(0, 0); break;
      case "quarter": chooseQuarter(b.dataset.w, id, v); break;
      case "quarterDone": finishQuarter(b.dataset.w); break;
      case "closeFb": setFeedback(b.dataset.w, v); break;
      case "closeFocus": setClosing(b.dataset.w, { focus: closingFor(addDays(b.dataset.w, 7)).focus === v ? null : v }); break;
      case "closeSkip": setClosing(b.dataset.w, { skip: !closingFor(addDays(b.dataset.w, 7)).skip }); break;
      case "closeCue": { const a = areasList().find((x) => x.k === v); if (a) setClosing(b.dataset.w, { ifText: a.cue.trim() }); break; }
      case "closeWeek": closeWeek(b.dataset.w); break;
      case "wpReset": {
        const weeks = shownWeeks();
        if (confirm(`Visszaállítod ezt a hetet (${weekRange(weeks.at(-1))}${weeks.length > 1 ? ", és a mai napot" : ""}) az alapvázra? A beírt Blokkok és Kimenetek törlődnek.`)) {
          mutate((s) => { weeks.forEach((w) => { delete s.weekPlans[w]; }); }); mirrorSched();
        }
        break;
      }
      case "autoAdd": mutate((s) => {
        const last = s.autoItems[s.autoItems.length - 1], bl = blocksList();
        s.autoItems.push({ id: newId(), block: last && bl.some((x) => x.k === last.block) ? last.block : (bl[0] || {}).k || "", text: "", dow: 7, hour: 8 });
      }); break;
      case "autoDel": if (confirm("Törlöd ezt az automatikus tételt? (A telefonon már bekerült tételek maradnak.)")) { mutate((s) => { s.autoItems = s.autoItems.filter((x) => x.id !== id); }); mirrorSched(); } break;
      case "mgDone": mutate((s) => { s.mediumGoalStatus = { achieved: true, achievedDate: todayStr() }; }); break;
      case "mgUndo": mutate((s) => { s.mediumGoalStatus = { achieved: false, achievedDate: null }; }); break;
      case "wishToggle": Wish.toggle(id); break;
      case "wishDel": Wish.remove(id); break;
      case "shopSetup": setupShop(); break;
      case "backup": runBackup(); break;
      case "shopCode": showCode = !showCode; render(); break;
      case "shopCopy": navigator.clipboard.writeText(shopCode || "").then(() => flash("A kód a vágólapon.")).catch(() => flash("Nem sikerült másolni: jelöld ki a kódot kézzel.", 4000)); break;
      case "healthDone": mutate((s) => { const h = byId(s.health.items), t = todayStr(); h.lastAddressed = t; h.log = [...new Set([...(h.log || []), t])]; }); break;
      case "healthDel": if (confirm("Törlöd ezt a területet?")) mutate((s) => { s.health.items = s.health.items.filter((x) => x.id !== id); }); break;
      case "presDel": if (confirm("Törlöd ezt az elvet?")) mutate((s) => { s.presence.items = s.presence.items.filter((x) => x.id !== id); }); break;
      case "ideaStatus": mutate((s) => { const i = byId(s.ideas); if (i.status === v) return; i.status = v; i.history = [...(i.history || []), { status: v, date: todayStr() }]; }); break;
      case "ideaDel": if (confirm("Törlöd ezt az ötletet?")) mutate((s) => { s.ideas = s.ideas.filter((x) => x.id !== id); }); break;
      case "rel": if (weekDays(weekKey()).some((d) => stepOn(d, v))) { flash("Ezt a napi kártyán jelölted; ott tudod visszavonni.", 4000); break; }
        mutate((s) => {
        const bucket = s.relationships.weekly, k = weekKey(), entry = bucket[k] || {};
        bucket[k] = { ...entry, [v]: !entry[v] };
      }); break;
      case "setupAdd": setupAdd(b.dataset.list); break;
      case "setupHide": setupHide(b.dataset.list, id); break;
      case "setupShow": setupShow(b.dataset.list, id); break;
      case "setupMove": setupMove(b.dataset.list, id, Number(v)); break;
      case "setupFlag": setupFlag(b.dataset.list, id, v, b.checked); break;
      case "obNext": { const st = obStep(); if (obCheck(st)) obGo(st + 1); break; }
      case "obBack": obGo(obStep() - 1); break;
      case "obDone": obDone(); break;
      case "obAdd": obAdd(b.dataset.list); break;
      case "obDel": obDel(b.dataset.list, id); break;
      case "obSocial": editSetup((su) => { const on = !su.areas.find((x) => x.id === id).social; su.areas.forEach((x) => { delete x.social; }); if (on) su.areas.find((x) => x.id === id).social = true; }); break;
      case "obRest": editPlan((p) => { p.days = { ...p.days, [v]: "Pihenő" }; }); break;
      case "obSocialDay": editPlan((p) => { const n = Number(v); p.socialDays = p.socialDays.includes(n) ? p.socialDays.filter((x) => x !== n) : [...p.socialDays, n].sort(); }); break;
      case "obAuto": mutate((s) => {
        if (!b.checked) { s.autoItems = s.autoItems.filter((a) => a.id !== OB_AUTO); return; }
        if (!s.autoItems.some((a) => a.id === OB_AUTO)) s.autoItems.push({ id: OB_AUTO, block: (blocksList()[0] || {}).k || "", text: "Heti tervezés", dow: 7, hour: 8 });
      }); break;
    }
  });

  document.addEventListener("input", (e) => {
    const t = e.target;
    if (!state) return;
    if (t.dataset.anchor) setAnchor(t.dataset.anchor, t.value);
    else if (t.dataset.field) {
      const path = t.dataset.field.split(".");
      mutate((s) => {
        let cur = s;
        for (let i = 0; i < path.length - 1; i++) cur = cur[path[i]];
        cur[path.at(-1)] = t.type === "number" ? (t.value === "" ? 0 : Number(t.value)) : t.value;
      }, false);
      if (t.dataset.field === "planNote") mirrorSched();
    } else if (t.dataset.ob) {
      const [list, sid, f] = t.dataset.ob.split("|");
      editSetup((su) => {
        const x = su[list].find((y) => y.id === sid);
        if (!x) return;
        x[f] = f === "target" ? Math.max(0, Math.min(7, Math.round(Number(t.value) || 0))) : String(t.value).slice(0, f === "why" ? 160 : 40);
      }, false);
    } else if (t.dataset.obDay) {
      editPlan((p) => { p.days = { ...p.days, [t.dataset.obDay]: String(t.value).slice(0, 80) }; }, false);
    } else if ("obAuto" in t.dataset) {
      mutate((s) => { const a = s.autoItems.find((x) => x.id === OB_AUTO); if (a) a.block = t.value; }, false);
    } else if (t.dataset.closing) {
      const [w, f] = t.dataset.closing.split("|");
      setClosing(w, { [f]: String(t.value).slice(0, 160) }, false);
      const now = $("#ifThenNow"), c = closingFor(addDays(w, 7)), r = state.reports[w];
      if (now) now.innerHTML = ifThenPreview({ ...c, ifText: c.ifText ?? suggestIf(r) });
      if ($("#closePrint")) $("#closePrint").innerHTML = closePrint(addDays(w, 7));
    } else if (t.dataset.quarterGoal) {
      const [sunday, key] = t.dataset.quarterGoal.split("|");
      setDecision(sunday, key, { goal: clampGoal(t.value) }, false);
    } else if (t.dataset.setup) {
      const [list, sid, f] = t.dataset.setup.split("|");
      const max = { desc: 120, why: 160, counts: 160, cue: 80 }[f] || 40;
      editSetup((su) => { const x = su[list].find((y) => y.id === sid); if (x) x[f] = String(t.value).slice(0, max); }, f === "color" || f === "icon" || f === "role" || f === "warnKind");
    } else if (t.dataset.auto) {
      const [aid, f] = t.dataset.auto.split("|");
      mutate((s) => {
        const a = s.autoItems.find((x) => x.id === aid);
        if (!a) return;
        if (f === "hour") a.hour = Math.max(0, Math.min(23, Math.round(Number(t.value) || 0)));
        else if (f === "dow") a.dow = Number(t.value);
        else a[f] = t.value;
      }, false);
      mirrorSched();
    } else if (t.dataset.money) {
      // Csak számjegyet tartunk meg, és gépelés közben ezresekre tagoljuk; a kurzor a helyén marad.
      const digitsBefore = t.value.slice(0, t.selectionStart).replace(/\D/g, "").length;
      const num = Number(t.value.replace(/\D/g, "").slice(0, 12)) || 0;
      t.value = fmtThousands(num);
      let pos = 0;
      for (let seen = 0; pos < t.value.length && seen < digitsBefore; pos++) if (/\d/.test(t.value[pos])) seen++;
      try { t.setSelectionRange(pos, pos); } catch {}
      const [a, b] = t.dataset.money.split(".");
      mutate((s) => { s[a][b] = num; }, false);
    } else if (t.dataset.wp) {
      const [w, n, f] = t.dataset.wp.split("|");
      mutate((s) => {
        // Az első szerkesztéskor a hét a váz mostani szövegével indul, hogy később ne változzon vele.
        const wp = s.weekPlans[w] || (s.weekPlans[w] = Object.fromEntries(weekSchedule(w).map((r, i) => [i + 1, { ...r }])));
        wp[n] = { ...(wp[n] || {}), [f]: t.value };
      }, false);
      mirrorSched();
    } else if (t.dataset.planDay) {
      editPlan((p) => { p.days = { ...p.days, [t.dataset.planDay]: t.value }; }, false);
      mirrorSched();
    } else if (t.dataset.planTarget) {
      editPlan((p) => { p.targets = { ...p.targets, [t.dataset.planTarget]: Math.max(0, Math.min(7, Number(t.value) || 0)) }; }, false);
      const next = $("#planNext"); if (next) next.innerHTML = planNextHtml();
    } else if (t.dataset.wish) {
      Wish.edit(t.dataset.wish, { text: t.value });
    } else if (t.dataset.wishPrice) {
      Wish.edit(t.dataset.wishPrice, { price: t.value === "" ? null : Math.max(0, Number(t.value)) });
      $("#wishTotal").innerHTML = wishTotalHtml();
    }
  });

  document.addEventListener("keydown", (e) => {
    const t = e.target;
    if (e.key === "Enter" && t.dataset && t.dataset.addInput) { e.preventDefault(); addTo(t.dataset.addInput, t.value); }
  });

  // ---------- átrendezés (vásárlási lista) ----------
  // Húzáskor a kártya az egeret/ujjat követi, a többi kártya finoman félrecsúszik a helyéről,
  // elengedéskor a kártya a helyére siklik, és csak utána mentünk. Billentyűvel: fogantyú + ↑/↓.
  const SETTLE_MS = 180;
  const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function saveWishOrder(ids, focusId) {
    Wish.reorder(ids);
    const g = $(`.wish[data-id="${focusId}"] .grip`); if (g) g.focus();
  }

  let drag = null;
  document.addEventListener("pointerdown", (e) => {
    const h = e.target.closest("[data-drag]");
    if (!h || !state || drag) return;
    e.preventDefault();
    try { h.setPointerCapture(e.pointerId); } catch {}
    const row = h.closest(".wish");
    const rows = [...row.parentElement.querySelectorAll(".wish:not(.done)")]; // a kész tételek a helyükön maradnak (alul)
    const rects = rows.map((r) => r.getBoundingClientRect());
    const from = rows.indexOf(row);
    const gap = rows.length > 1 ? rects[1].top - rects[0].bottom : 0;
    drag = { row, rows, rects, from, to: from, step: rects[from].height + gap, startY: e.clientY, dy: 0 };
    row.classList.add("dragging");
    rows.forEach((r) => { if (r !== row) r.classList.add("shifting"); });
    document.body.classList.add("is-dragging");
  });

  document.addEventListener("pointermove", (e) => {
    if (!drag || drag.settling) return;
    const { row, rows, rects, from, step } = drag;
    // A kártya nem húzható ki a lista tetejénél/aljánál messzebbre.
    const min = rects[0].top - rects[from].top, max = rects.at(-1).bottom - rects[from].bottom;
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
    const { row, rows, rects, from, to } = d;
    const offset = to > from ? rects[to].bottom - rects[from].bottom : to < from ? rects[to].top - rects[from].top : 0;
    row.classList.add("settling");
    row.style.transform = offset ? `translateY(${offset}px)` : "";
    const finish = () => {
      drag = null;
      document.body.classList.remove("is-dragging");
      if (to === from) {
        rows.forEach((r) => { r.classList.remove("dragging", "shifting", "settling"); r.style.transform = ""; });
        if (Math.abs(d.dy) < 3) row.querySelector(".grip").focus(); // csak kattintás volt: jöhetnek a nyilak
        return;
      }
      const ids = rows.map((r) => r.dataset.id);
      ids.splice(to, 0, ids.splice(from, 1)[0]);
      saveWishOrder(ids, row.dataset.id); // újrarajzol: a kártyák már a végleges helyükön vannak
    };
    if (reduceMotion()) finish(); else setTimeout(finish, SETTLE_MS);
  }
  document.addEventListener("pointerup", endDrag);
  document.addEventListener("pointercancel", endDrag);

  // A kerék közepe billentyűvel is (Enter, szóköz).
  document.addEventListener("keydown", (e) => {
    const h = state && e.target.closest && e.target.closest(".hub");
    if (!h || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    spinWheel(h.dataset.v, true);
  });

  // Billentyű: a két kártya helyet cserél, egy rövid csúszó animációval.
  document.addEventListener("keydown", (e) => {
    const h = e.target.closest && e.target.closest("[data-drag]");
    if (!h || drag || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    const rows = [...h.closest(".wish-list").querySelectorAll(".wish:not(.done)")];
    const row = h.closest(".wish"), from = rows.indexOf(row), to = from + (e.key === "ArrowUp" ? -1 : 1);
    if (to < 0 || to >= rows.length) return;
    const before = new Map(rows.map((r) => [r.dataset.id, r.getBoundingClientRect().top]));
    const ids = rows.map((r) => r.dataset.id);
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    saveWishOrder(ids, row.dataset.id);
    if (reduceMotion()) return;
    document.querySelectorAll(".wish-list .wish:not(.done)").forEach((r) => {
      const d = before.get(r.dataset.id) - r.getBoundingClientRect().top;
      if (!d) return;
      r.style.transform = `translateY(${d}px)`;
      r.getBoundingClientRect(); // a kiinduló helyzet rögzítése, hogy az átmenet elinduljon
      r.classList.add("settling");
      r.style.transform = "";
      setTimeout(() => r.classList.remove("settling"), SETTLE_MS);
    });
  });

  // ---------- helyi demó (csak localhost/#demo; nincs Firebase, nincs mentés) ----------
  if (DEMO_NEW) {
    // Új fiók utánzása (#demo-uj): üres állapot, setup nélkül → a bevezetés látszik.
    state = freshState();
    itemsLoaded = true; daysLoaded = true;
    shopState = "none";
    prepareState();
    window.__hidDemoState = () => state; // csak a helyi demóban, ellenőrzéshez
    show("app");
    $("#today").textContent = fmtDate(todayStr());
    window.__hidDemoSched = schedDoc;
    window.__hidDemoConfig = configDoc;
    window.__hidDemoNoReport = noReportField;
    setSaveStatus("Demó (új fiók): nincs mentés");
    render();
    return;
  }
  if (DEMO) {
    state = freshState();
    // Kitalált, semleges példanevek (egy kész bevezetésű fiók): négy ág, nyolc terület (egy nyitva tartott, kettő csak gyűjt),
    // két bevételi forrás, két kapcsolat.
    state.setup = {
      v: 2,
      blocks: [
        { id: "munka", label: "Munka", color: "green", watch: true },
        { id: "tanulas", label: "Tanulás", color: "gold", watch: true },
        { id: "otthon", label: "Otthon", color: "blue" },
        { id: "bevasarlas", label: "Bevásárlás", color: "purple" },
      ],
      areas: [
        { id: "munka", label: "Munka", color: "green", target: 2 }, { id: "tanulas", label: "Tanulás", color: "gold", target: 1 },
        { id: "sport", label: "Sport", color: "red", target: 2, cue: "munka után, hazaérés előtt" }, { id: "zene", label: "Zene", color: "indigo", target: 2 },
        { id: "pihenes", label: "Feltöltődés", color: "blue", target: 0, recharge: true, open: true }, { id: "tarsas", label: "Társas", color: "purple", target: 2, social: true },
        { id: "olvasas", label: "Olvasás", color: "teal", target: 0, collect: true }, { id: "kert", label: "Kert", color: "olive", target: 0, collect: true },
      ],
      incomeSources: [{ id: "fizetes", label: "Fizetés" }, { id: "mellek", label: "Mellékállás" }],
      relations: [
        { id: "baratok", label: "Barátok", desc: "tettem valamit, ami közelebb visz a barátaimhoz" },
        { id: "csalad", label: "Család", desc: "tettem valamit, ami közelebb visz a családomhoz" },
      ],
      doneAt: Date.now(),
    };
    state.planNote = "Példa megjegyzés a heti tervhez.";
    state.mediumGoalReminder = "Példa emlékeztető.";
    state.autoItems = [{ id: "a1", block: "otthon", text: "Heti tervezés", dow: 7, hour: 8 }];
    state.health.items = [{ id: "h1", label: "Éves orvosi vizsgálat", lastAddressed: null }, { id: "h2", label: "Rendszeres testmozgás", lastAddressed: todayStr() }];
    state.presence.items = [{ id: "p1", label: "Esti séta telefon nélkül" }];
    state.ideas = [{ id: "i1", text: "Példa ötlet", date: todayStr(), status: "parkolva" }];
    state.income = { fizetes: 450000, mellek: 120000 };
    state.thresholds = { min: 400000, midLow: 450000, midHigh: 550000, big: 700000 }; // kitalált példaszámok
    state.wishlist = [{ id: "w1", text: "Első", done: false, price: 12 }, { id: "w2", text: "Második", done: true, price: 8 }, { id: "w3", text: "Harmadik", done: false }];
    const now = Date.now();
    [["munka", "Beszámoló", false], ["munka", "Anyag átnézése", false], ["munka", "Kész dolog", true], ["tanulas", "Fejezet 3", false], ["otthon", "Csap javítása", false], ["bevasarlas", "Tej", false], ["bevasarlas", "Kenyér", false], ["bevasarlas", "Tojás", false]]
      .forEach(([block, text, done], i) => items.set("d" + i, { id: "d" + i, block, text, done, deleted: false, updatedAt: now - i * 3600000 }));
    items.set("dl", { id: "dl", block: "munka", text: "Egyeztetés", done: false, deleted: false, later: true, note: "választ várok", updatedAt: now - 86400000 });
    // Kitalált napi kártyák az elmúlt 4 hétre (mintha a telefonról jöttek volna).
    const today = todayStr();
    state.trackingStart = addDays(weekKey(), -21);
    state.incomeMonth = "2026-08"; // a demó a hónapváltást is megmutatja
    state.health.items[0].lastAddressed = addDays(today, -40);
    let seed = 7;
    const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
    const byDow = { 1: ["munka"], 2: ["sport", "zene"], 3: ["tanulas"], 4: ["sport", "zene"], 5: ["munka", "tarsas"], 6: ["munka", "tarsas"], 7: ["pihenes", "tarsas"] };
    for (let i = 27; i >= 1; i--) {
      const d = addDays(today, -i);
      if (d < state.trackingStart || rnd() < 0.12) continue;
      const ok = rnd() > 0.3;
      const areas = (ok ? byDow[isoDow(d)] : rnd() > 0.5 ? ["tarsas"] : []).concat(rnd() > 0.7 ? ["olvasas"] : [], rnd() > 0.8 ? ["kert"] : []);
      const e = { plan: ok ? "igen" : rnd() > 0.5 ? "reszben" : "nem", took: ok ? [] : [rnd() > 0.5 ? "tarsas" : "faradtsag"], energy: 2 + Math.floor(rnd() * 4),
        areas, rest: ["pihenes", "dolgoztam", "dolgoztam", "menekules", "tulsok"][Math.floor(rnd() * 5)],
        anchor: rnd() > 0.4 ? ["Végre összeállt egy régóta húzódó feladat.", "Hosszú séta a parkban.", "Jó beszélgetés egy régi ismerőssel.", "Elolvastam egy jó fejezetet.", "Fáradt nap, de a terv tartott."][Math.floor(rnd() * 5)] : null };
      e.at =Object.fromEntries(Object.keys(e).map((k) => [k, now - i * 86400000]));
      phoneDays.set(d, e);
    }
    itemsLoaded = true; daysLoaded = true;
    shopState = "none"; // a demóban a „Bekapcsolás” gomb csak a memóriában költözteti át a listát
    state.plans = [{ from: weekKey(parseDay(state.trackingStart)), ...clone(PLAN_DEFAULT), targets: { munka: 2, tanulas: 1, sport: 2, zene: 2, tarsas: 2 } }];
    prepareState();
    window.__hidDemoState = () => state; // csak a helyi demóban, ellenőrzéshez
    window.__hidDemoTask = quarterTask;
    window.__hidDemoConfig = configDoc;
    window.__hidDemoSched = schedDoc;
    state.closings[weekKey()] = { focus: "sport", ifText: "túlóra után érek haza", thenText: "átöltözöm, és tíz percet mozgok" };
    state.plans[0].days = { 1: "Munka", 2: "Edzés + zene", 3: "Tanulás", 4: "Edzés + zene", 5: "Szabad", 6: "Munka / tanulás", 7: "Pihenés" };
    show("app");
    $("#today").textContent = fmtDate(todayStr());
    setSaveStatus("Demó: nincs mentés");
    render();
    return;
  }

  // Asztali appként telepíthető (saját, gyorsítótár nélküli service worker).
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();

// Saját kérdőablak a böngésző sima confirm() ablaka helyett, a telefonos app kinézetében.
// Használat: Kerdes.ask("Törlöd ezt a tételt?", "a tétel szövege", "Törlés").then((ok) => { ... })
// Mégse, a háttérre koppintás és az Esc = nem.
const Kerdes = (() => {
  let dlg = null, done = null;
  const close = (ok) => { if (!dlg || !dlg.open) return; dlg.close(); const d = done; done = null; if (d) d(ok); };
  function build() {
    dlg = document.createElement("dialog");
    dlg.className = "kerdes";
    dlg.innerHTML = `<div class="kerdes-b"><p class="kerdes-t"></p><p class="kerdes-d"></p>
      <div class="kerdes-g"><button type="button" class="kerdes-no">Mégse</button><button type="button" class="kerdes-ok"></button></div></div>`;
    dlg.querySelector(".kerdes-no").addEventListener("click", () => close(false));
    dlg.querySelector(".kerdes-ok").addEventListener("click", () => close(true));
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(false); });
    dlg.addEventListener("click", (e) => { if (e.target === dlg) close(false); });
    document.body.appendChild(dlg);
  }
  function ask(title, detail = "", okLabel = "Törlés") {
    if (!dlg) build();
    if (done) close(false);
    dlg.querySelector(".kerdes-t").textContent = title;
    const d = dlg.querySelector(".kerdes-d");
    d.textContent = detail; d.hidden = !detail;
    dlg.querySelector(".kerdes-ok").textContent = okLabel;
    return new Promise((res) => {
      done = res;
      dlg.showModal();
      dlg.querySelector(".kerdes-no").focus();
    });
  }
  return { ask };
})();

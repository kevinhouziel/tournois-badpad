/* Reçoit ce que hook.js a vu, garde seulement les champs utiles dans le stockage local de l'extension. */
(function () {
  var st = { homId: '', paires: null, joueurs: {}, ts: 0 };
  function load(cb) { chrome.storage.local.get('moja', function (r) { if (r && r.moja) st = r.moja; cb(); }); }
  function badge() {
    var par = (st.paires || []).filter(function (p) { return !p.statut || p.statut === 'PAR'; });
    var np = par.length, nj = Object.keys(st.joueurs).length;
    var ok = np && par.every(function (p) { return st.joueurs[p.j1] && st.joueurs[p.j2]; });
    var b = document.getElementById('tp-moja-badge');
    if (!b) {
      if (!document.body) return;
      b = document.createElement('div'); b.id = 'tp-moja-badge';
      b.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;background:#9b1a2f;color:#fff;font:600 13px/1.3 system-ui,sans-serif;padding:8px 12px;border-radius:10px;box-shadow:0 2px 8px rgba(0,0,0,.3);pointer-events:none';
      document.body.appendChild(b);
    }
    b.textContent = 'Tableaux Padel : ' + np + ' paire' + (np > 1 ? 's' : '') + (ok ? ' prête' + (np > 1 ? 's' : '') : ' (' + nj + ' joueurs chargés, attends…)');
  }
  function clean(j) {
    return { nom: j.nom || '', prenom: j.prenom || '', club: j.clubLibelle || '', classement: j.classementPadel == null ? '' : String(j.classementPadel),
      mail: j.mail || '', tel: j.numTel || '', sexe: j.sexe || '', age: j.ageSportif == null ? '' : j.ageSportif,
      epreuve: (j.epreuves && j.epreuves[0]) ? { libelle: j.epreuves[0].libelle || '', type: j.epreuves[0].typeEpreuvePadel || '', date: j.epreuves[0].dateDebut || '', code: j.epreuves[0].codeNatureEpreuve || '' } : null };
  }
  window.addEventListener('message', function (e) {
    var d = e.data; if (e.source !== window || !d || d.tpMoja !== 1 || !Array.isArray(d.data)) return;
    load(function () {
      if (st.homId !== d.homId) st = { homId: d.homId, paires: null, joueurs: {}, ts: 0 };
      if (d.kind === 'paires') {
        st.paires = d.data.filter(function (p) { return p && p.jouId1 && p.jouId2; }).map(function (p) {
          return { position: p.position, statut: p.insStatutCode || '', j1: String(p.jouId1), j2: String(p.jouId2), insId: p.insId };
        });
      } else {
        d.data.forEach(function (j) { if (j && j.jouId) st.joueurs[String(j.jouId)] = clean(j); });
      }
      st.ts = Date.now();
      chrome.storage.local.set({ moja: st }, badge);
    });
  });
})();

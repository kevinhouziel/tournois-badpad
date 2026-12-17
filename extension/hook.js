/* S'exécute dans la page MOJA. Observe seulement les réponses que la page charge déjà
   (paires inscrites et joueurs). Ne lit ni ne copie jamais le jeton de connexion. */
(function () {
  if (window.__tpMojaHook) return; window.__tpMojaHook = true;
  var of = window.fetch; if (!of) return;
  window.fetch = function () {
    var args = arguments, p = of.apply(this, args);
    try {
      var u = String(args[0] && args[0].url ? args[0].url : args[0]);
      var m = /\/(paires|joueurs)\?[^#]*homId=(\d+)/.exec(u);
      if (m) {
        p.then(function (r) {
          if (!r || !r.ok) return;
          r.clone().json().then(function (d) {
            window.postMessage({ tpMoja: 1, kind: m[1], homId: m[2], data: d }, '*');
          }).catch(function () {});
        }).catch(function () {});
      }
    } catch (e) {}
    return p;
  };
})();

/* Sur tournois-badpad.fr : répond à la demande « importer depuis MOJA » de l'appli. */
(function () {
  document.documentElement.setAttribute('data-tp-moja', '1');
  window.addEventListener('message', function (e) {
    var d = e.data; if (e.source !== window || !d || d.type !== 'tp-moja-get') return;
    chrome.storage.local.get('moja', function (r) {
      window.postMessage({ type: 'tp-moja-data', data: (r && r.moja) || null }, '*');
    });
  });
})();

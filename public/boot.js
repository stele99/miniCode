// Schriftgröße und Design vor dem ersten Zeichnen setzen (kein Flackern)
(function () {
  try {
    var f = +localStorage.getItem('mc-font');
    var t = localStorage.getItem('mc-theme');
    var d = document.documentElement;
    if (f >= 12 && f <= 26) d.style.setProperty('--fs', f + 'px');
    if (t === 'light' || t === 'dark') d.dataset.theme = t;
  } catch (e) { /* ohne Speicher: Standard */ }
})();

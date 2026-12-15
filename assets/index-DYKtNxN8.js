(function () {
  var k = 'pulso_cache_bust_v21';
  if (!sessionStorage.getItem(k)) {
    sessionStorage.setItem(k, '1');
    var sep = window.location.search ? '&' : '?';
    window.location.replace(window.location.pathname + window.location.search + sep + 'v=' + Date.now());
  }
})();

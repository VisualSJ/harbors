try {
  var t = window.localStorage.getItem('harbor.theme')
  if (t === 'warm' || t === 'dark') {
    document.documentElement.dataset.theme = t
    document.documentElement.style.colorScheme = t === 'warm' ? 'light' : 'dark'
  }
} catch (_) {}

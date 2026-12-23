try {
  var t = window.localStorage.getItem('harbor.theme')
  if (t === 'warm' || t === 'dark') {
    var cs = t === 'warm' ? 'light only' : 'dark'
    var tc = t === 'warm' ? '#eceef2' : '#19191c'
    document.documentElement.dataset.theme = t
    document.documentElement.style.colorScheme = cs
    var csm = document.querySelector('meta[name="color-scheme"]')
    if (csm) csm.setAttribute('content', cs)
    var tcm = document.querySelector('meta[name="theme-color"]')
    if (tcm) tcm.setAttribute('content', tc)
  }
} catch (_) {}

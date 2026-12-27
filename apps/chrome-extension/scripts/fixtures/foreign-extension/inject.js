if (new URLSearchParams(location.search).has('foreign')) {
  const f = document.createElement('iframe');
  f.src = chrome.runtime.getURL('frame.html');
  document.body.append(f);
}

'use strict';
// Chromium only: opened by background.js while the extension has no site access.
const allow = document.getElementById('allow');
const note = document.getElementById('note');
const origins = chrome.runtime.getManifest().optional_host_permissions;

function done() {
  allow.textContent = 'Done';
  allow.disabled = true;
  note.textContent = 'Pages that were already open refresh when you switch to them. You can close this tab.';
}
chrome.permissions.contains({ origins }).then(granted => { if (granted) done(); });
// The request must come straight from the click.
allow.addEventListener('click', async () => {
  if (await chrome.permissions.request({ origins })) done();
});

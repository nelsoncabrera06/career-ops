// content.js — bridges the side panel to the page.
//
// The heavy lifting is NOT here: `extractFormDom()` / `fillFormDom()` come from
// content/extract-dom.js, which is generated from
// web/src/lib/apply/extract-dom.mjs — the same functions the dashboard's
// Playwright apply flow uses. This file only answers messages.
//
// It has no network access and no answers of its own. It writes exactly the
// values it is handed, and it cannot click anything: there is no code path here
// that reaches a button, a link, or a form submit.

if (!globalThis.__coApplyReady) {
  globalThis.__coApplyReady = true;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "CO_EXTRACT") {
      try {
        const { title, fields } = extractFormDom();
        // `location.href` rather than the tab's URL: without host permission
        // Chrome hides tab.url, but the page always knows where it is.
        sendResponse({ ok: true, title, url: location.href, fields });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
      return false;
    }

    if (msg?.type === "CO_ATTACH_CV") {
      try {
        sendResponse({ ok: true, ...attachResumeDom(msg.file || {}) });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
      return false;
    }

    if (msg?.type === "CO_FILL") {
      // `true` keeps the message channel open: fillFormDom is async now (a
      // combobox needs to open and wait for its popup), so the response is sent
      // later. Returning false here would close the channel immediately and the
      // panel would see an undefined reply.
      fillFormDom(msg.values || {}).then(
        (result) => sendResponse({ ok: true, ...result }),
        (e) => sendResponse({ ok: false, error: String(e?.message || e) }),
      );
      return true;
    }

    return false;
  });
}

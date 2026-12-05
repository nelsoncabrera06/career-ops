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

  /**
   * What this page is about, for the chat's offer context.
   *
   * Best-effort and READ-ONLY: schema.org JobPosting is the reliable source
   * (Greenhouse, Ashby and Workday embed it), then page metadata, then a couple
   * of stable posting-header selectors. It never guesses from the URL: an empty
   * field is a valid answer and the panel lets the user type it by hand, while
   * a wrong guess silently poisons every answer that follows.
   */
  function describePageDom() {
    const clean = (s, max) =>
      String(s || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);
    const meta = (sel) => clean(document.querySelector(sel)?.getAttribute("content"), 200);

    const out = { title: clean(document.title, 200), url: location.href, company: "", role: "" };

    // 1. schema.org JobPosting.
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      let data;
      try {
        data = JSON.parse(script.textContent || "null");
      } catch {
        continue;
      }
      const roots = Array.isArray(data) ? data : [data];
      for (const root of roots) {
        const nodes = root && Array.isArray(root["@graph"]) ? root["@graph"] : [root];
        for (const node of nodes) {
          if (!node || typeof node !== "object") continue;
          const type = node["@type"];
          const isJob = type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"));
          if (!isJob) continue;
          const org = node.hiringOrganization;
          const company = typeof org === "string" ? org : org?.name;
          if (!out.company && clean(company, 120)) out.company = clean(company, 120);
          if (!out.role && clean(node.title, 120)) out.role = clean(node.title, 120);
        }
      }
      if (out.company && out.role) break;
    }

    // 2. Page metadata.
    if (!out.company) out.company = meta('meta[property="og:site_name"]') || meta('meta[name="application-name"]');

    // 3. Title patterns. Greenhouse carries no JSON-LD and no company markup,
    //    but its form page is titled "Job Application for {role} at {company}".
    if (!out.company || !out.role) {
      const m = /^Job Application for (.+?) at (.+)$/i.exec(out.title);
      if (m) {
        if (!out.role) out.role = clean(m[1], 120);
        if (!out.company) out.company = clean(m[2], 120);
      }
    }

    // 4. Posting-header selectors. Short on purpose — see the guess warning above.
    if (!out.company) {
      out.company = clean(document.querySelector("[data-company], .company-name, .posting-company")?.textContent, 120);
    }

    return out;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "CO_PAGE_CONTEXT") {
      try {
        sendResponse({ ok: true, ...describePageDom() });
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
      return false;
    }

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

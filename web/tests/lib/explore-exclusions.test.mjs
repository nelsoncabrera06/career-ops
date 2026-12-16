// Explore exclusions — applied/evaluated/dismissed/deleted postings must not
// reappear, even when the cached offer URL carries tracking params or the
// tracker role is a shortened form of the posting title.
//
// Run:  node --test tests/lib/explore-exclusions.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  companyRoleKey,
  exploreUrlKey,
  isOfferExcluded,
  makeExclusionIndex,
} from "../../src/lib/explore-exclusions.mjs";

test("URL keys drop tracking params and trailing slashes", () => {
  const applied = "https://ar.computrabajo.com/ofertas-de-trabajo/oferta-de-trabajo-de-cloud-engineer-gcp-ssr-hibrido-caba-en-parque-patricios-5953E528E4DA33FD61373E686DCF3405";
  const offer = `${applied}?utm_source=joppy&utm_campaign=scan`;
  assert.equal(exploreUrlKey(offer), exploreUrlKey(applied));
});

test("markdown link URL cells key like bare URLs", () => {
  const url = "https://www.empleosit.com.ar/display-job/133311/Ingeniero.html";
  assert.equal(exploreUrlKey(`[empleosit.com.ar](${url})`), exploreUrlKey(url));
});

test("an applied offer is excluded by URL even when the title has a suffix", () => {
  const appliedUrl = "https://ar.computrabajo.com/ofertas/5953";
  const app = { url: appliedUrl, company: "Kaizen Recursos Humanos", role: "Cloud Engineer GCP SSr" };
  const excluded = makeExclusionIndex({
    urlKeys: [exploreUrlKey(app.url)],
    companyRoleKeys: [companyRoleKey(app.company, app.role)],
  });
  assert.equal(
    isOfferExcluded({ url: `${appliedUrl}?utm_source=scan`, company: "Kaizen Recursos Humanos", title: "Cloud Engineer GCP SSr - Híbrido / CABA" }, excluded),
    true,
  );
  assert.equal(
    isOfferExcluded({ url: "https://other.example/job/7", company: "Other Co", title: "Cloud Engineer GCP SSr" }, excluded),
    false,
  );
});

test("company+role key excludes the same posting under a different URL", () => {
  const excluded = makeExclusionIndex({
    urlKeys: [],
    companyRoleKeys: [companyRoleKey("PROGRES S.A.", "Ingeniero/a de Datos Sr. o S/Sr – Azure")],
  });
  assert.equal(
    isOfferExcluded({ url: "https://mirror.example/job/9", company: "  progres s.a. ", title: "INGENIERO/A DE DATOS SR. O S/SR – AZURE" }, excluded),
    true,
  );
});

test("an empty company+role key never suppresses anything", () => {
  const excluded = makeExclusionIndex({ urlKeys: [], companyRoleKeys: ["|"] });
  assert.equal(isOfferExcluded({ url: "https://x.example/job/1", company: "", title: "" }, excluded), false);
});

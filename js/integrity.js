export const probability = n => Number.isFinite(n) && n >= 0 && n <= 1;
export const validChoice = (a, keys) => a && (keys.has(a.choice) || a.choice === "other") && probability(a.confidence);
export const validScore = a => a && Number.isFinite(a.score) && a.score >= 0 && a.score <= 3;

// A conflicting answer is missing, never "last answer wins".
export function indexAnswers(rows, ids, field = "idx") {
  const byId = new Map(ids.map((id,i) => [id,i]));
  const seen = new Set();
  const out = new Map();
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    const i = id ? byId.get(id) : r[field];
    if (!Number.isInteger(i) || i < 0 || i >= ids.length) continue;
    if (seen.has(i) || (r[field] != null && r[field] !== i)) out.delete(i);
    else out.set(i, r);
    seen.add(i);
  }
  return out;
}

export function replaceDecision(tab, decision, fingerprint) {
  if (!decision || decision.status !== "done" || !probability(decision.categoryConfidence)) {
    tab.retryNeeded = true;
    if (!tab.decision && decision) tab.decision = decision;
    return false;
  }
  tab.decision = { ...decision, categoriesFingerprint: fingerprint };
  if (tab.ambiguousInput) {
    tab.decision.needsReview = true;
    tab.decision.finalCategory = "__review__";
  }
  delete tab.retryNeeded;
  return true;
}

export function ambiguousInputs(tabs, compact) {
  const first = new Map(), conflicts = new Set();
  for (const tab of tabs) {
    const key = JSON.stringify(compact(tab, ""));
    const prior = first.get(key);
    if (prior && prior.url !== tab.url) {
      conflicts.add(prior);
      conflicts.add(tab);
    } else if (!prior) first.set(key, tab);
  }
  return conflicts;
}

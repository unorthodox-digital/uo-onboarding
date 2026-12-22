/** @param {string} slug */
export function isPageSlug(slug) {
  return /^[a-z0-9][a-z0-9-]{0,127}$/.test(slug);
}

/** @param {string} slug */
export function isStateSlug(slug) {
  // Delivery and launch checklists use a suffix in their storage pathname.
  return isPageSlug(slug) || isPageSlug(slug.replace(/--(?:delivery|launch)$/, ""));
}

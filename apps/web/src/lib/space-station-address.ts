/**
 * Space station's own address (the `panelRoute` setting) as the web app handles it: where its section is, which
 * domains it may use, and which one the section's domain select shows. Pure, so the unit tests import it (no imports
 * from the web app).
 */

/**
 * The id of the Space station address section on the Domains page: /domains#space-station-address opens the page
 * there. Settings, the Networks page, the Domains page's Routes and the command palette link to it.
 */
export const ADDRESS_SECTION_ID = 'space-station-address'

/**
 * The domains Space station's address may use: those with HTTPS (Let's Encrypt or the local CA). On plain HTTP its
 * password and session cookie would cross the network in the clear, so the server refuses them
 * (`domains.setPanelRoute`).
 */
export function addressDomains<D extends { scheme: 'http' | 'https' }>(domains: readonly D[]): D[] {
  return domains.filter((d) => d.scheme === 'https')
}

/**
 * The domain the section's select shows, given the ids it lists: the first of `preferred` that the list has (a
 * domain just added from the section, once the refreshed list has it; then the one picked; then the current
 * address's), else the first listed, or '' with none. An id the list lacks is never returned: another tab removed
 * the domain, or it is plain HTTP, and the select would show an empty value.
 */
export function pickAddressDomain(
  ids: readonly string[],
  preferred: readonly (string | null | undefined)[],
): string {
  for (const id of preferred) if (id && ids.includes(id)) return id
  return ids[0] ?? ''
}

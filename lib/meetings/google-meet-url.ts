/**
 * lib/meetings/google-meet-url.ts — Phase 2B.6.53 (AUTH-1U / F-46-03) & Phase 2B.6.55 (AUTH-1W / F-54-01)
 * Pure isomorphic canonical Google Meet URL validator (zero Node-only dependencies).
 *
 * Approved DEC-50-02 through DEC-50-07 acceptance rules (with F-54-01 RFC 3986 query hardening):
 * - Scheme: https: only
 * - Hostname: exact literal 'meet.google.com' (no subdomains, lookalikes, trailing dot, or percent-encoding)
 * - Credentials: no username or password
 * - Port: no explicit port (including :443, :444, :8080)
 * - Path / meeting code: exact lowercase 3-4-3 format '/[a-z]{3}-[a-z]{4}-[a-z]{3}' (uppercase rejected, not normalized)
 * - Query string: optional nonempty RFC 3986 query ('?' followed by 1+ pchar / '/' / '?' units);
 *   rejects bare '?', raw whitespace, control characters, malformed percent-encoding, and non-RFC-3986 chars;
 *   permits valid percent-encoded sequences such as '%20' without an artificial parameter-name allowlist
 * - Fragment: rejected everywhere (both bare '#...' and '?...#...')
 */

export const GOOGLE_MEET_CODE_REGEX = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

/**
 * Strict RFC 3986 Section 3.4 nonempty query grammar (leading '?' + 1 or more valid query units):
 *   query-unit = unreserved / sub-delims / ":" / "@" / "/" / "?" / pct-encoded
 * Rejects bare '?', raw whitespace, ASCII/Unicode control chars, fragments ('#'),
 * and any '%' not immediately followed by exactly two ASCII hex digits.
 */
export const GOOGLE_MEET_QUERY_REGEX =
  /^\?(?:[A-Za-z0-9\-._~:/?@!$&'()*+,;=]|%[0-9A-Fa-f]{2})+$/;

export const GOOGLE_MEET_URL_REGEX =
  /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:\?(?:[A-Za-z0-9\-._~:/?@!$&'()*+,;=]|%[0-9A-Fa-f]{2})+)?$/;

export function isValidGoogleMeetUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0) return false;

  // Phase 2B.6.58 (AUTH-1Z / PA-57-01 / DEC-50-09 & DEC-50-10):
  // Validate the EXACT provided string without trimming or rewriting.
  // Leading or trailing whitespace (ordinary spaces, tabs, CR/LF, NBSP, U+2003, U+FEFF, etc.)
  // is strictly rejected here. User-submission trimming is isolated to normalizeGoogleMeetUrl().

  // 1. Strict raw-string canonical check BEFORE URL parsing:
  //    Rejects leading/trailing whitespace, percent-encoded hostnames (e.g. meet%2egoogle.com),
  //    explicit :443 or other ports, embedded credentials (user:pass@), uppercase codes,
  //    non-3-4-3 slugs, bare '?', raw whitespace/control characters, malformed percent-encoding,
  //    and any '#' fragment.
  if (!GOOGLE_MEET_URL_REGEX.test(url)) {
    return false;
  }

  // 2. Structural WHATWG URL parser defense-in-depth verification:
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname !== 'meet.google.com') return false;
    if (parsed.host !== 'meet.google.com') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (parsed.port !== '') return false;
    if (parsed.hash !== '') return false;
    if (!parsed.pathname.startsWith('/')) return false;
    const code = parsed.pathname.slice(1);
    if (!GOOGLE_MEET_CODE_REGEX.test(code)) return false;
    const queryIdx = url.indexOf('?');
    if (queryIdx !== -1) {
      const rawQuery = url.slice(queryIdx);
      if (!GOOGLE_MEET_QUERY_REGEX.test(rawQuery)) return false;
      if (parsed.search.length <= 1 || !GOOGLE_MEET_QUERY_REGEX.test(parsed.search)) return false;
    } else if (parsed.search !== '') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

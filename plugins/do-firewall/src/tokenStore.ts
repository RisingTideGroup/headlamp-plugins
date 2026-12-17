/**
 * The person's own DO token is kept only in FirewallPage's memory (React state): it is gone
 * when they leave the page or reload, is dropped when DigitalOcean rejects it, never leaves this
 * browser except as the Authorization header to api.digitalocean.com, and is never written to
 * storage, the cluster or a log.
 *
 * Earlier versions kept it in sessionStorage under this key; clear any copy still there.
 */
const LEGACY_KEY = 'do-firewall.token';

export function clearStoredToken(): void {
  try {
    window.sessionStorage.removeItem(LEGACY_KEY);
  } catch {
    /* storage blocked: nothing was stored */
  }
}

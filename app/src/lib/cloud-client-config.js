// These are public application identifiers, never client secrets or tokens.
// Publishers may supply defaults at build time; a connection can override them.
const configured = typeof __COVELET_CLOUD_CLIENT_IDS__ === 'undefined' ? {} : __COVELET_CLOUD_CLIENT_IDS__;
export function publicCloudClientId(provider) {
  const value = configured?.[provider];
  return typeof value === 'string' && /^[A-Za-z0-9._-]{3,256}$/.test(value) ? value : '';
}

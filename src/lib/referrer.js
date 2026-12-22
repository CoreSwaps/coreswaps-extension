// Who sent the user to the site, as the page names it with a swap request. Same rule as
// referrerName in web/src/lib/referrer.ts.
const VALID = /^[A-Za-z0-9._-]{1,64}$/;

// A referrer name as it is sent: lower case. "" for anything the core would refuse.
export function referrerName(raw) {
  if (typeof raw !== "string") return "";
  const name = raw.trim();
  return VALID.test(name) ? name.toLowerCase() : "";
}

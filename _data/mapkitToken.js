// MapKit JS token for posts that opt into a map (front matter `map:`).
//
// The token is made in the Apple Developer portal (Maps > Tokens), restricted
// to domains, with an expiry. No Apple private key is used or stored here, so
// nothing secret is exposed to the build or to npm install scripts.
//
// Two build variables, set in Workers Builds (Settings > Build > Variables and
// secrets), never committed:
//   MAPKIT_TOKEN_PREVIEW     used by every build except `main` and by local dev
//   MAPKIT_TOKEN_PRODUCTION  used only by `main` builds (benjaminchait.net)
// Workers Builds sets WORKERS_CI_BRANCH on every build. A preview token is never
// used on `main`, so a token that allows preview hosts can't reach the live site.
//
// With no token, or an expired one, this returns null and posts render
// without a map.

module.exports = () => {
  const isProduction = process.env.WORKERS_CI_BRANCH === "main";
  const name = isProduction ? "MAPKIT_TOKEN_PRODUCTION" : "MAPKIT_TOKEN_PREVIEW";
  const token = (process.env[name] || "").trim();
  if (!token) return null;

  // Log the expiry (never the token) so an old token shows up in build logs.
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString("utf8")
    );
    if (payload.exp) {
      const daysLeft = Math.floor((payload.exp * 1000 - Date.now()) / 86400000);
      if (daysLeft < 0) {
        console.warn(`[mapkitToken] ${name} has expired; building without maps.`);
        return null;
      }
      if (daysLeft < 30) {
        console.warn(`[mapkitToken] ${name} expires in ${daysLeft} days; make a new one.`);
      }
    }
  } catch {
    // Not a readable JWT payload; use it as is and let MapKit JS judge it.
  }

  return token;
};

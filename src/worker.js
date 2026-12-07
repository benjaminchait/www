// Cloudflare Worker: proxy/rewrite rules + static asset serving
//
// Handles proxy routes before falling through to static assets.
// Static assets (in _site/) are served via the ASSETS binding,
// which also honors _redirects (301/302 only).

const PROXY_ROUTES = [
  {
    pattern: /^\/assets\/newsletter\/(.+)$/,
    target: "https://newsletter.benjaminchait.workers.dev/assets/newsletter/$1",
  },
  {
    // Deprecated: renamed to /assets/newsletter/* (March 2026); retained for backwards compatibility
    pattern: /^\/assets\/buttondown\/(.+)$/,
    target: "https://newsletter.benjaminchait.workers.dev/assets/buttondown/$1",
  },
  {
    pattern: /^\/pio\/js\/(pa-APRvGagy0VA6BeYF-WUim\.js)$/,
    target: "https://plausible.io/js/$1",
    analytics: true,
  },
  {
    pattern: /^\/pio\/api\/event$/,
    target: "https://plausible.io/api/event",
    analytics: true,
  },
];

// Only the real site counts toward analytics. Every other hostname that serves these
// pages (branch and commit previews and the plain workers.dev URL, plus local dev)
// gets an inert response instead of a call to Plausible.
const ANALYTICS_HOST = "benjaminchait.net";

// An empty script for the snippet, and the 202 "ok" Plausible itself sends for an
// accepted event, so nothing errors in the page.
function analyticsOff(request) {
  if (request.method === "POST") {
    return new Response("ok", { status: 202, headers: { "Cache-Control": "no-store" } });
  }
  return new Response("/* analytics off on this host */", {
    headers: { "Content-Type": "application/javascript", "Cache-Control": "no-store" },
  });
}

// MapKit JS tokens for posts with a map. The page asks for one when MapKit needs it,
// and again when it expires. Each token lasts 30 minutes and only works on the
// hostname that served the page. The Apple Maps key stays in Worker secrets
// (APPLE_MAPS_TEAM_ID, APPLE_MAPS_KEY_ID, APPLE_MAPS_PRIVATE_KEY); without them,
// this returns 503 and posts show no map.
const MAPKIT_TOKEN_PATH = "/mapkit/token";
const MAPKIT_TOKEN_SECONDS = 30 * 60;

// Hostnames allowed to get a token: the site, its workers.dev and preview URLs
// (behind Cloudflare Access), and local dev.
function mapkitHostAllowed(hostname) {
  return (
    hostname === "benjaminchait.net" ||
    hostname === "www.benjaminchait.workers.dev" ||
    hostname.endsWith("-www.benjaminchait.workers.dev") ||
    hostname === "localhost" ||
    hostname === "127.0.0.1"
  );
}

let mapkitKey; // { pem, key }: the imported signing key, reused within an isolate

async function mapkitSigningKey(pem) {
  if (mapkitKey && mapkitKey.pem === pem) return mapkitKey.key;
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]
  );
  mapkitKey = { pem, key };
  return key;
}

function base64url(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function mapkitToken(request, env, url) {
  const noStore = { "Cache-Control": "no-store" };
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405, headers: { ...noStore, Allow: "GET" } });
  }
  if (!mapkitHostAllowed(url.hostname)) {
    return new Response("Not found", { status: 404, headers: noStore });
  }
  const { APPLE_MAPS_TEAM_ID, APPLE_MAPS_KEY_ID, APPLE_MAPS_PRIVATE_KEY } = env;
  if (!APPLE_MAPS_TEAM_ID || !APPLE_MAPS_KEY_ID || !APPLE_MAPS_PRIVATE_KEY) {
    return new Response("Maps not configured", { status: 503, headers: noStore });
  }

  try {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "ES256", kid: APPLE_MAPS_KEY_ID, typ: "JWT" };
    const payload = {
      iss: APPLE_MAPS_TEAM_ID,
      iat: now,
      exp: now + MAPKIT_TOKEN_SECONDS,
      scope: "mapkit_js",
      origin: url.hostname,
    };
    const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
    // WebCrypto's ECDSA signature is already the raw r||s form that ES256 needs.
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      await mapkitSigningKey(APPLE_MAPS_PRIVATE_KEY),
      new TextEncoder().encode(signingInput)
    );
    return new Response(`${signingInput}.${base64url(signature)}`, {
      headers: { ...noStore, "Content-Type": "text/plain" },
    });
  } catch {
    return new Response("Maps unavailable", { status: 503, headers: noStore });
  }
}

const VIDEO_PREFIX = "/assets/video/";

// Serve a video from the R2 "www-video" bucket, with Range support so browsers can
// seek and iOS can play. Keys under "originals/" are archive copies and stay private.
async function serveVideo(request, env, key) {
  if (!key || key.startsWith("originals/") || key.includes("..")) {
    return new Response("Not found", { status: 404 });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  const object = request.method === "HEAD"
    ? await env.VIDEO.head(key)
    : await env.VIDEO.get(key, { range: request.headers, onlyIf: request.headers });
  if (!object) return new Response("Not found", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/octet-stream");

  // Conditional request that didn't match: R2 returns metadata only, no body.
  if (request.method === "GET" && !object.body) {
    return new Response(null, { status: 304, headers });
  }

  let status = 200;
  if (object.range && request.headers.has("Range")) {
    const { offset = 0, length = object.size - offset } = object.range;
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set("Content-Length", String(length));
    status = 206;
  } else {
    headers.set("Content-Length", String(object.size));
  }

  return new Response(request.method === "HEAD" ? null : object.body, { status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === MAPKIT_TOKEN_PATH) return mapkitToken(request, env, url);

    if (path.startsWith(VIDEO_PREFIX)) {
      let key;
      try {
        key = decodeURIComponent(path.slice(VIDEO_PREFIX.length));
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      return serveVideo(request, env, key);
    }

    for (const route of PROXY_ROUTES) {
      const match = path.match(route.pattern);
      if (match) {
        if (route.analytics && url.hostname !== ANALYTICS_HOST) return analyticsOff(request);

        // Build the upstream URL by replacing capture groups
        let upstream = route.target;
        for (let i = 1; i < match.length; i++) {
          upstream = upstream.replace(`$${i}`, match[i]);
        }

        // Copy headers, but remove Host so the fetch sets the correct upstream host.
        // Also forward the real client IP for Plausible analytics.
        const headers = new Headers(request.headers);
        headers.delete("host");
        const clientIp = request.headers.get("CF-Connecting-IP");
        if (clientIp) headers.set("X-Forwarded-For", clientIp);

        const proxyRequest = new Request(upstream, {
          method: request.method,
          headers,
          body: request.method !== "GET" && request.method !== "HEAD"
            ? request.body
            : undefined,
          redirect: "follow",
        });

        const response = await fetch(proxyRequest);

        // Return upstream response, stripping set-cookie
        const responseHeaders = new Headers(response.headers);
        responseHeaders.delete("set-cookie");

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
        });
      }
    }

    // No proxy match — serve static assets (honors _redirects automatically)
    const response = await env.ASSETS.fetch(request);
    if (response.status !== 404) return response;
    return notFoundPage(request, env);
  },
};

// The ASSETS binding returns an empty 404 for unknown paths (not_found_handling
// is "none", which keeps navigation requests to /assets/video/* and /pio/*
// reaching this Worker). Serve the built 404 page instead, with a 404 status.
// "/404" rather than "/404.html": html_handling redirects the .html form.
async function notFoundPage(request, env) {
  const page = await env.ASSETS.fetch(new URL("/404", request.url));
  if (!page.ok) return new Response("Not found", { status: 404 });

  const headers = new Headers(page.headers);
  headers.delete("ETag");
  return new Response(request.method === "HEAD" ? null : page.body, {
    status: 404,
    headers,
  });
}

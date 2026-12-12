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

// --- Map lab (branch-only proof of concept, not for main) ---------------------
//
// Two ways to show Apple Maps on the favorites pages, both signed here with the
// Apple Maps key in Worker secrets (APPLE_MAPS_TEAM_ID, APPLE_MAPS_KEY_ID,
// APPLE_MAPS_PRIVATE_KEY). Without them, both answer 503.
//
// 1. /mapkit/token: a 30-minute MapKit JS token for the interactive map, only for
//    the site's own hostnames (as in the parked www#167).
// 2. /maps/snap/<id>-<light|dark>.png: a static map image. The Worker looks the id
//    up in /maps/snapshots.json (built from the SF page), signs that exact request,
//    fetches it from Apple once and keeps it in the edge cache. Visitors never
//    contact Apple, and only listed maps can be drawn.

const MAPKIT_TOKEN_PATH = "/mapkit/token";
const MAPKIT_TOKEN_SECONDS = 30 * 60;
const SNAPSHOT_PREFIX = "/maps/snap/";
const SNAPSHOT_MANIFEST = "/maps/snapshots.json";

function mapkitHostAllowed(hostname) {
  return (
    hostname === "benjaminchait.net" ||
    hostname === "www.benjaminchait.workers.dev" ||
    hostname.endsWith("-www.benjaminchait.workers.dev") ||
    hostname === "localhost" ||
    hostname === "127.0.0.1"
  );
}

let mapsKey; // { pem, key }: the imported signing key, reused within an isolate

async function mapsSigningKey(pem) {
  if (mapsKey && mapsKey.pem === pem) return mapsKey.key;
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]
  );
  mapsKey = { pem, key };
  return key;
}

function base64url(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ES256 over the text; WebCrypto's ECDSA output is already the raw r||s form.
async function es256(env, text) {
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    await mapsSigningKey(env.APPLE_MAPS_PRIVATE_KEY),
    new TextEncoder().encode(text)
  );
  return base64url(signature);
}

function mapsConfigured(env) {
  return Boolean(env.APPLE_MAPS_TEAM_ID && env.APPLE_MAPS_KEY_ID && env.APPLE_MAPS_PRIVATE_KEY);
}

async function mapkitToken(request, env, url) {
  const noStore = { "Cache-Control": "no-store" };
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405, headers: { ...noStore, Allow: "GET" } });
  }
  if (!mapkitHostAllowed(url.hostname)) return new Response("Not found", { status: 404, headers: noStore });
  if (!mapsConfigured(env)) return new Response("Maps not configured", { status: 503, headers: noStore });

  try {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "ES256", kid: env.APPLE_MAPS_KEY_ID, typ: "JWT" };
    const payload = {
      iss: env.APPLE_MAPS_TEAM_ID,
      iat: now,
      exp: now + MAPKIT_TOKEN_SECONDS,
      scope: "mapkit_js",
      origin: url.hostname,
    };
    const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
    return new Response(`${signingInput}.${await es256(env, signingInput)}`, {
      headers: { ...noStore, "Content-Type": "text/plain" },
    });
  } catch {
    return new Response("Maps unavailable", { status: 503, headers: noStore });
  }
}

// A visible stand-in when a snapshot can't be drawn, so a preview shows why.
function snapshotUnavailable(reason) {
  const text = String(reason).replace(/[<&>]/g, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="360" viewBox="0 0 600 360">` +
    `<rect width="600" height="360" fill="#e9ecef"/>` +
    `<text x="300" y="185" font-family="system-ui, sans-serif" font-size="22" fill="#495057" text-anchor="middle">Map unavailable: ${text}</text></svg>`;
  return new Response(svg, {
    status: 503,
    headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" },
  });
}

let snapshotManifest; // Map of id to params, from /maps/snapshots.json, per isolate

async function snapshotParams(request, env, id) {
  if (!snapshotManifest) {
    const res = await env.ASSETS.fetch(new URL(SNAPSHOT_MANIFEST, request.url));
    if (!res.ok) return null;
    const list = await res.json();
    snapshotManifest = new Map(list.map((s) => [s.id, s.params]));
  }
  return snapshotManifest.get(id) || null;
}

async function serveSnapshot(request, env, ctx, name) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const match = name.match(/^([a-z0-9-]+)-(light|dark)\.png$/);
  if (!match) return new Response("Not found", { status: 404 });
  const [, id, colorScheme] = match;

  const params = await snapshotParams(request, env, id);
  if (!params) return new Response("Not found", { status: 404 });
  if (!mapsConfigured(env)) return snapshotUnavailable("no Apple Maps key on this Worker");

  // Same URL, no query string: the edge cache key.
  const cacheKey = new Request(new URL(`${SNAPSHOT_PREFIX}${name}`, request.url).toString());
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const query = Object.entries({ ...params, colorScheme })
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");
  const signedPath = `/api/v1/snapshot?${query}&teamId=${encodeURIComponent(env.APPLE_MAPS_TEAM_ID)}&keyId=${encodeURIComponent(env.APPLE_MAPS_KEY_ID)}`;

  let upstream;
  try {
    const signature = await es256(env, signedPath);
    // Nothing about the visitor goes to Apple: a plain server-side request.
    upstream = await fetch(`https://snapshot.apple-mapkit.com${signedPath}&signature=${signature}`, {
      headers: { Referer: "https://benjaminchait.net/" },
    });
  } catch {
    return snapshotUnavailable("request to Apple failed");
  }
  if (!upstream.ok) return snapshotUnavailable(`Apple answered ${upstream.status}`);

  const response = new Response(upstream.body, {
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") || "image/png",
      // The id changes whenever the map's settings change, so copies can live long.
      "Cache-Control": "public, max-age=604800",
    },
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === MAPKIT_TOKEN_PATH) return mapkitToken(request, env, url);
    if (path.startsWith(SNAPSHOT_PREFIX)) {
      return serveSnapshot(request, env, ctx, path.slice(SNAPSHOT_PREFIX.length));
    }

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

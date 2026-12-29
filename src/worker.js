// Cloudflare Worker: page counts, mini-maps, R2 video, proxy/rewrite rules + static asset serving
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

// What _includes/count.js reports, for our own analytics. The pages run beside
// Plausible and don't wait for this: it answers at once, and the "analytics"
// Worker counts it afterwards. The visitor's address, browser and rough place come
// from the request; that Worker uses the first two and doesn't save them.
const COUNT_PATH = "/count";
const COUNT_LIMIT = 4000; // characters; a real report is a few hundred

async function countView(request, env, ctx, url) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  const counted = url.hostname === ANALYTICS_HOST && request.headers.get("Origin") === `https://${ANALYTICS_HOST}`;
  if (counted && env.ANALYTICS && Number(request.headers.get("Content-Length") || 0) <= COUNT_LIMIT) {
    const body = await request.text();
    const { country, region, city, latitude, longitude, asn, asOrganization, httpProtocol, verifiedBotCategory } = request.cf || {};
    if (body.length <= COUNT_LIMIT) {
      ctx.waitUntil(
        env.ANALYTICS.count({
          site: ANALYTICS_HOST,
          body,
          ip: request.headers.get("CF-Connecting-IP") || "",
          ua: request.headers.get("User-Agent") || "",
          cf: { country, region, city, lat: latitude, lon: longitude, asn, org: asOrganization, protocol: httpProtocol, category: verifiedBotCategory },
        }).catch((e) => console.error(`count: ${e.message}`))
      );
    }
  }
  return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });
}

// Mini-maps for the favorites pages (lib/minimaps.js). Pages point at
// /maps/snap/<id>-<light|dark>.png. The Worker looks the id up in
// /maps/snapshots.json (written by the build), signs that exact Apple Maps Web
// Snapshots request with the key in Worker secrets (APPLE_MAPS_TEAM_ID,
// APPLE_MAPS_KEY_ID, APPLE_MAPS_PRIVATE_KEY), fetches it once and keeps it in the
// edge cache. Visitors never contact Apple, and only listed maps can be drawn.
const SNAPSHOT_PREFIX = "/maps/snap/";
const SNAPSHOT_MANIFEST = "/maps/snapshots.json";

let snapshotKey; // { pem, key }: the imported signing key, reused within an isolate

async function snapshotSigningKey(pem) {
  if (snapshotKey && snapshotKey.pem === pem) return snapshotKey.key;
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]
  );
  snapshotKey = { pem, key };
  return key;
}

// ES256 over the text, base64url. WebCrypto's ECDSA output is already raw r||s.
async function signSnapshotPath(env, text) {
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    await snapshotSigningKey(env.APPLE_MAPS_PRIVATE_KEY),
    new TextEncoder().encode(text)
  );
  let binary = "";
  for (const b of new Uint8Array(signature)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// When a map can't be drawn: a plain gray tile on the live site, and the reason
// on previews, so a problem shows where it can be fixed.
function snapshotUnavailable(url, reason, detail = "") {
  const clean = (s) => String(s).replace(/[<&>]/g, "").slice(0, 70);
  const live = url.hostname === ANALYTICS_HOST;
  const text = live ? "" : `Map unavailable: ${clean(reason)}`;
  // Apple's own error message, in smaller type, so the next failure says why.
  const more = live || !detail ? "" :
    `<text x="300" y="192" font-family="system-ui, sans-serif" font-size="14" fill="#495057" text-anchor="middle">${clean(detail)}</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300" viewBox="0 0 600 300">` +
    `<rect width="600" height="300" fill="#dee2e6"/>` +
    `<text x="300" y="158" font-family="system-ui, sans-serif" font-size="22" fill="#495057" text-anchor="middle">${text}</text>${more}</svg>`;
  return new Response(svg, { status: 503, headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" } });
}

let snapshotList; // Map of id to params, from /maps/snapshots.json, per isolate

async function snapshotParams(request, env, id) {
  if (!snapshotList) {
    const res = await env.ASSETS.fetch(new URL(SNAPSHOT_MANIFEST, request.url));
    if (!res.ok) return null;
    snapshotList = new Map((await res.json()).map((s) => [s.id, s.params]));
  }
  return snapshotList.get(id) || null;
}

async function serveSnapshot(request, env, ctx, url, name) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const match = name.match(/^([a-z0-9-]+)-(light|dark)\.png$/);
  if (!match) return new Response("Not found", { status: 404 });
  const [, id, colorScheme] = match;

  const params = await snapshotParams(request, env, id);
  if (!params) return new Response("Not found", { status: 404 });
  const { APPLE_MAPS_TEAM_ID, APPLE_MAPS_KEY_ID, APPLE_MAPS_PRIVATE_KEY } = env;
  if (!APPLE_MAPS_TEAM_ID || !APPLE_MAPS_KEY_ID || !APPLE_MAPS_PRIVATE_KEY) {
    return snapshotUnavailable(url, "no Apple Maps key on this Worker");
  }

  // Cached by path alone; the id changes whenever the map does.
  const cacheKey = new Request(new URL(`${SNAPSHOT_PREFIX}${name}`, url).toString());
  const cached = await caches.default.match(cacheKey);
  if (cached) return cached;

  // Apple needs every value URL-encoded and the signature last.
  const query = Object.entries({ ...params, colorScheme })
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");
  const path = `/api/v1/snapshot?${query}&teamId=${encodeURIComponent(APPLE_MAPS_TEAM_ID)}&keyId=${encodeURIComponent(APPLE_MAPS_KEY_ID)}`;

  let upstream;
  try {
    // A server-side request: nothing about the visitor goes to Apple.
    upstream = await fetch(`https://snapshot.apple-mapkit.com${path}&signature=${await signSnapshotPath(env, path)}`);
  } catch {
    return snapshotUnavailable(url, "request to Apple failed");
  }
  if (!upstream.ok) {
    const body = await upstream.text().catch(() => "");
    let detail = body;
    try {
      const parsed = JSON.parse(body);
      detail = [parsed.error?.message, ...(parsed.error?.details || [])].filter(Boolean).join(": ") || body;
    } catch {}
    console.error(`snapshot ${match[1]}: Apple answered ${upstream.status}: ${body.slice(0, 500)}`);
    return snapshotUnavailable(url, `Apple answered ${upstream.status}`, detail);
  }

  const response = new Response(upstream.body, {
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") || "image/png",
      "Cache-Control": "public, max-age=604800",
    },
  });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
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

    if (path === COUNT_PATH) return countView(request, env, ctx, url);

    if (path.startsWith(SNAPSHOT_PREFIX)) {
      return serveSnapshot(request, env, ctx, url, path.slice(SNAPSHOT_PREFIX.length));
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

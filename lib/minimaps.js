// Mini-maps for the favorites pages.
//
// A markdown-it plugin that reads the Apple Maps links already on a page and adds
// a small static map at the right edge of each list line that links a place.
// Nothing is typed twice: the coordinates come from each link's ll= or
// coordinate= value.
//
// The images are Apple Maps Web Snapshots, but the page only ever points at this
// site: /maps/snap/<id>-<light|dark>.png. src/worker.js signs each request with
// the Apple Maps key, fetches it from Apple and caches it, so visitors never
// contact Apple and pages run no script. The Worker only signs the maps listed in
// /maps/snapshots.json, which this file writes after each build.
//
// It runs only on pages whose data sets `minimaps: true` (about/favorites/favorites.json).

const crypto = require("crypto");

// Apple refuses a snapshot whose URL is too long (HTTP 414): 53 pins in one map
// failed on a preview on 2026-12-12, at about 6,100 characters. Apple doesn't
// publish the limit, so each map's settings stay under 1,700 characters, which
// keeps the whole signed URL under 2,000. The build fails if one is over.
const MAX_QUERY = 1700;

// Dot color (hex without "#", as Apple expects).
const COLOR = "d9480f";

const snapshots = new Map(); // id -> params, for /maps/snapshots.json

function queryLength(params) {
  return Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&").length;
}

function register(slug, params) {
  if (queryLength(params) > MAX_QUERY) {
    throw new Error(`minimaps: the ${slug} map is ${queryLength(params)} characters, over ${MAX_QUERY}`);
  }
  // The id changes whenever the map's settings change, so cached copies never go stale.
  const hash = crypto.createHash("sha1").update(JSON.stringify(params)).digest("hex").slice(0, 10);
  const id = `${slug}-${hash}`;
  snapshots.set(id, params);
  return id;
}

// A place from an Apple Maps link, or null if the link has no coordinates.
function placeFromHref(href, text) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.hostname !== "maps.apple.com") return null;
  const ll = url.searchParams.get("ll") || url.searchParams.get("coordinate");
  if (!ll) return null;
  const [lat, lng] = ll.split(",").map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    href, lat, lng,
    name: url.searchParams.get("name") || url.searchParams.get("q") || text,
    address: url.searchParams.get("address"),
    placeId: url.searchParams.get("place-id"),
  };
}

const point = (lat, lng, digits = 5) => `${lat.toFixed(digits)},${lng.toFixed(digits)}`;

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// <picture> with a dark version, sized so the page doesn't jump as it loads.
function picture(id, size, alt) {
  const [w, h] = size.split("x");
  return `<picture><source media="(prefers-color-scheme: dark)" srcset="/maps/snap/${id}-dark.png">` +
    `<img src="/maps/snap/${id}-light.png" alt="${escapeHtml(alt)}" width="${w}" height="${h}" loading="lazy" decoding="async"></picture>`;
}

// Zoom and center that fit every place, with a margin, in a map of this size.
function fit(places, size, maxZoom = 15) {
  const [w, h] = size.split("x").map(Number);
  const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const lats = places.map((p) => p.lat);
  const lngs = places.map((p) => p.lng);
  const [minLat, maxLat, minLng, maxLng] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const pad = 1.5;
  // At zoom z the world is 256 * 2^z points wide.
  const zx = Math.log2((w * 360) / (Math.max(maxLng - minLng, 1e-6) * pad * 256));
  const zy = Math.log2((h * 2 * Math.PI) / (Math.max(mercY(maxLat) - mercY(minLat), 1e-6) * pad * 256));
  const centerLat = (Math.atan(Math.sinh((mercY(minLat) + mercY(maxLat)) / 2)) * 180) / Math.PI;
  return {
    center: point(centerLat, (minLng + maxLng) / 2),
    z: Math.max(2, Math.min(maxZoom, Math.floor(Math.min(zx, zy)))),
  };
}

// Apple refused a map with 11 dots (HTTP 400) while one with 8 loaded, so a
// tile shows at most ten. Apple doesn't publish the limit.
const MAX_DOTS = 10;

// A tile sits at the right edge of its line: 96 points of map, shown at half
// that size (3em). It shows a dot for every place its line links, zoomed to fit
// them all; a line with one place is zoomed in on its street.
function tileHtml(slug, places) {
  const size = "96x96";
  const seen = new Set();
  const dots = places.filter((p) => {
    const key = point(p.lat, p.lng);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_DOTS);
  const area = dots.length === 1 ? { center: point(dots[0].lat, dots[0].lng), z: 14 } : fit(dots, size);
  const id = register(`${slug}-tile`, {
    ...area, size, scale: 2, poi: 1, lang: "en-US",
    annotations: JSON.stringify(dots.map((p) => ({ point: point(p.lat, p.lng), color: COLOR, markerStyle: "dot" }))),
  });
  const first = places[0];
  if (dots.length > 1) {
    const label = `Directions through ${dots.map((p) => p.name).join(", ")} in Apple Maps`;
    return `<a class="map-tile" href="${escapeHtml(directionsHref(dots))}" aria-label="${escapeHtml(label)}">${picture(id, size, "")}</a>`;
  }
  const label = `Open ${first.name} in Apple Maps`;
  return `<a class="map-tile" href="${escapeHtml(first.href)}" aria-label="${escapeHtml(label)}">${picture(id, size, "")}</a>`;
}

// Apple Maps directions from the line's first place to its last, through the
// ones between, in the order the line names them (unified Maps URLs, iOS 18.4
// and macOS 15.4 or later). Each stop is its street address where the link has
// one, so Maps finds the business, and its coordinates otherwise. No travel mode is set,
// so Maps uses the reader's usual one.
function directionsHref(stops) {
  // A street address finds the business; a park's link often has only a city or
  // a road for its address, so those use the link's coordinates instead.
  const where = (p) => (p.address && /^\d/.test(p.address) ? p.address : point(p.lat, p.lng, 6));
  const params = new URLSearchParams();
  const [source, destination] = [stops[0], stops[stops.length - 1]];
  const between = stops.slice(1, -1);
  params.append("source", where(source));
  if (source.placeId) params.append("source-place-id", source.placeId);
  for (const p of between) params.append("waypoint", where(p));
  // Place IDs pair with waypoints by order, so add them only if every waypoint has one.
  if (between.length && between.every((p) => p.placeId)) {
    for (const p of between) params.append("waypoint-place-id", p.placeId);
  }
  params.append("destination", where(destination));
  if (destination.placeId) params.append("destination-place-id", destination.placeId);
  return `https://maps.apple.com/directions?${params.toString().replace(/\+/g, "%20")}`;
}

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function minimapsPlugin(md) {
  md.core.ruler.push("minimaps", (state) => {
    const data = state.env || {};
    if (!data.minimaps) return;
    const pageSlug = slugify((data.page && data.page.fileSlug) || data.title || "page");
    const tokens = state.tokens;

    // Pass 1: give each list line the places linked directly in it (not in a
    // list nested under it).
    const items = []; // { index, places, list }
    const open = []; // stack of open list items
    const lists = []; // stack of open lists; lists[0] is the top-level one

    tokens.forEach((t, i) => {
      if (t.type === "bullet_list_open" || t.type === "ordered_list_open") {
        lists.push(i);
      } else if (t.type === "bullet_list_close" || t.type === "ordered_list_close") {
        lists.pop();
      } else if (t.type === "list_item_open") {
        const item = { index: i, places: [], list: lists[0] };
        items.push(item);
        open.push(item);
      } else if (t.type === "list_item_close") {
        open.pop();
      } else if (t.type === "inline" && t.children) {
        let text = "";
        let href = null;
        for (const c of t.children) {
          if (c.type === "link_open") { href = c.attrGet("href"); text = ""; }
          else if (c.type === "text" && href) text += c.content;
          else if (c.type === "link_close" && href) {
            const place = placeFromHref(href, text);
            const owner = open[open.length - 1];
            if (place && owner) owner.places.push(place);
            href = null;
          }
        }
      }
    });

    // Pass 2: build the insertions, then apply them from the end so indexes hold.
    const inserts = []; // [index, token]
    const html = (content) => {
      const tok = new state.Token("html_block", "", 0);
      tok.content = content;
      return tok;
    };

    for (const item of items) {
      if (!item.places.length) continue;
      tokens[item.index].attrJoin("class", "has-map");
      // The top-level list keeps a column on its right for every tile in it.
      const list = tokens[item.list];
      if (!(list.attrGet("class") || "").includes("has-maps")) list.attrJoin("class", "has-maps");
      inserts.push([item.index + 1, html(tileHtml(pageSlug, item.places))]);
    }

    inserts.sort((a, b) => b[0] - a[0]);
    for (const [index, tok] of inserts) tokens.splice(index, 0, tok);
  });
}

module.exports = function minimaps(eleventyConfig, md) {
  md.use(minimapsPlugin);

  // The Worker signs only the maps in this list.
  eleventyConfig.on("eleventy.after", ({ dir }) => {
    const fs = require("fs");
    const path = require("path");
    const out = path.join(dir.output, "maps");
    fs.mkdirSync(out, { recursive: true });
    const list = [...snapshots].map(([id, params]) => ({ id, params })).sort((a, b) => a.id.localeCompare(b.id));
    fs.writeFileSync(path.join(out, "snapshots.json"), JSON.stringify(list));
  });
};

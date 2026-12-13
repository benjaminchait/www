// Mini-maps for the favorites pages.
//
// A markdown-it plugin that reads the Apple Maps links already on a page and adds
// small static maps: one beside each list line that links a place, and one for
// each area (each ### heading, plus the list before the first heading). Nothing
// is typed twice: the coordinates come from each link's ll= or coordinate= value.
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

// Apple also refuses a map with more than ten pins (HTTP 400): on 2026-12-13
// Boulder's area map with 11 dots failed while Washington DC's with 8 loaded,
// with every other setting the same. Apple doesn't publish this limit either,
// so maps keep to ten dots, and the build fails if one has more.
const MAX_DOTS = 10;

// Dot color per area, in page order (hex without "#", as Apple expects).
const COLORS = ["d9480f", "1971c2", "2b8a3e", "ae3ec9", "e67700", "0c8599", "c2255c"];

const snapshots = new Map(); // id -> params, for /maps/snapshots.json

function queryLength(params) {
  return Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&").length;
}

function register(slug, params) {
  if (params.annotations && JSON.parse(params.annotations).length > MAX_DOTS) {
    throw new Error(`minimaps: the ${slug} map has more than ${MAX_DOTS} dots`);
  }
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
  return { href, lat, lng, name: url.searchParams.get("name") || url.searchParams.get("q") || text };
}

const point = (lat, lng, digits = 5) => `${lat.toFixed(digits)},${lng.toFixed(digits)}`;

// Center and whole-number zoom that fit the places in a map of the given size,
// with room around them. (Apple answered 400 to maps sized with spn= on a
// preview, 2026-12-12; center and z= work, as the single-place tiles showed.)
function fit(places, size, maxZoom = 15) {
  const [w, h] = size.split("x").map(Number);
  const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const lats = places.map((p) => p.lat);
  const lngs = places.map((p) => p.lng);
  const [minLat, maxLat, minLng, maxLng] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const pad = 1.4;
  // At zoom z the world is 256 * 2^z points wide.
  const zx = Math.log2((w * 360) / (Math.max(maxLng - minLng, 1e-6) * pad * 256));
  const zy = Math.log2((h * 2 * Math.PI) / (Math.max(mercY(maxLat) - mercY(minLat), 1e-6) * pad * 256));
  const centerLat = (Math.atan(Math.sinh((mercY(minLat) + mercY(maxLat)) / 2)) * 180) / Math.PI;
  return {
    center: point(centerLat, (minLng + maxLng) / 2),
    z: Math.max(2, Math.min(maxZoom, Math.floor(Math.min(zx, zy)))),
  };
}

// Dots for an area map. Places so close that their dots would overlap anyway
// share one, and the grid grows until the map has at most MAX_DOTS dots and the
// request fits under MAX_QUERY.
function withDots(places, color, base) {
  for (const cell of [0, 0.001, 0.002, 0.004, 0.008, 0.016, 0.032, 0.064, 0.128, 0.256]) {
    const groups = new Map();
    for (const [i, p] of places.entries()) {
      const key = cell ? `${Math.round(p.lat / cell)}|${Math.round(p.lng / cell)}` : String(i);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }
    const dots = [...groups.values()].map((g) => ({
      point: point(g.reduce((t, p) => t + p.lat, 0) / g.length, g.reduce((t, p) => t + p.lng, 0) / g.length, 4),
      color,
      markerStyle: "dot",
    }));
    const params = { ...base, annotations: JSON.stringify(dots) };
    if (dots.length <= MAX_DOTS && queryLength(params) <= MAX_QUERY) return params;
  }
  throw new Error("minimaps: too many places for one area map, even merged");
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// <picture> with a dark version, sized so the page doesn't jump as it loads.
function picture(id, size, alt) {
  const [w, h] = size.split("x");
  return `<picture><source media="(prefers-color-scheme: dark)" srcset="/maps/snap/${id}-dark.png">` +
    `<img src="/maps/snap/${id}-light.png" alt="${escapeHtml(alt)}" width="${w}" height="${h}" loading="lazy" decoding="async"></picture>`;
}

// A tile takes the place of the line's bullet, so it is drawn small: 56 points
// (Apple's smallest is 50), shown at about half that, with no place labels.
function tileHtml(slug, places, color) {
  const size = "56x56";
  const area = places.length === 1
    ? { center: point(places[0].lat, places[0].lng), z: 14 }
    : fit(places, size);
  const id = register(`${slug}-tile`, {
    ...area, size, scale: 2, poi: 0, lang: "en-US",
    annotations: JSON.stringify(places.map((p) => ({ point: point(p.lat, p.lng), color, markerStyle: "dot" }))),
  });
  const label = `Open ${places[0].name} in Apple Maps`;
  return `<a class="map-tile" href="${escapeHtml(places[0].href)}" aria-label="${escapeHtml(label)}">${picture(id, size, "")}</a>`;
}

function areaHtml(slug, places, color, label) {
  const size = "600x300";
  const id = register(`${slug}-area`, withDots(places, color, {
    ...fit(places, size), size, scale: 2, t: "mutedStandard", poi: 0, lang: "en-US",
  }));
  return `<p class="map-area">${picture(id, size, `Map of ${label}`)}</p>\n`;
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

    // Pass 1: split the page into areas, and give each list line the places
    // linked directly in it (not in a list nested under it).
    const areas = [{ label: data.title || "this page", start: 0, firstList: -1, places: [] }];
    const items = []; // { index, places, area, depth }
    const open = []; // stack of open list items
    let listDepth = 0;

    tokens.forEach((t, i) => {
      if (t.type === "heading_open" && t.tag === "h3") {
        const label = (tokens[i + 1] && tokens[i + 1].content) || "";
        areas.push({ label, start: i, firstList: -1, places: [] });
      } else if (t.type === "bullet_list_open" || t.type === "ordered_list_open") {
        listDepth += 1;
        const area = areas[areas.length - 1];
        if (listDepth === 1 && area.firstList === -1) area.firstList = i;
      } else if (t.type === "bullet_list_close" || t.type === "ordered_list_close") {
        listDepth -= 1;
      } else if (t.type === "list_item_open") {
        const item = { index: i, places: [], area: areas.length - 1, depth: listDepth };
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
            if (place) {
              const owner = open[open.length - 1];
              if (owner) owner.places.push(place);
              // Area maps show the main list; places in nested lines are extras
              // (often far away) and would zoom the area out too much.
              if (!owner || owner.depth === 1) areas[areas.length - 1].places.push(place);
            }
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

    const mapped = areas.filter((a) => a.places.length);
    for (const item of items) {
      if (!item.places.length) continue;
      const color = COLORS[mapped.indexOf(areas[item.area]) % COLORS.length] || COLORS[0];
      tokens[item.index].attrJoin("class", "has-map");
      inserts.push([item.index + 1, html(tileHtml(pageSlug, item.places, color))]);
    }
    mapped.forEach((area, n) => {
      if (area.firstList === -1) return;
      inserts.push([area.firstList, html(areaHtml(pageSlug, area.places, COLORS[n % COLORS.length], area.label))]);
    });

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

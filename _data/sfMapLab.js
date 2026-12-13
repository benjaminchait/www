// Map lab (branch-only proof of concept, not for main).
//
// Reads the SF favorites page itself and pulls every Apple Maps link that carries
// coordinates, so the map concepts need no second copy of the places. It also lists
// the static map images (Apple Maps Web Snapshots) the lab pages use. The Worker
// signs only the snapshots named in that list (/maps/snapshots.json), so nobody
// can use the site's Apple Maps key to draw maps of their own.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const markdownIt = require("markdown-it");

const md = markdownIt({ html: true });
const SOURCE = path.join(__dirname, "..", "about", "favorites", "san-francisco.md");

// One color per section, used by every concept (hex without "#", as Apple expects).
const SECTION_COLORS = { SF: "d9480f", North: "2b8a3e", East: "1971c2" };

// Short walks built only from pairings the page already suggests. None are near
// home: the East (Berkeley) places get no walk.
const WALKS = [
  {
    slug: "outer-sunset",
    title: "Outer Sunset morning",
    blurb: "Breakfast sandwich, a snowy plover, then the beach.",
    stops: ["Devil", "Andytown", "Ocean Beach"],
  },
  {
    slug: "valencia",
    title: "Valencia Street to Dolores Park",
    blurb: "Coffee, chocolate and pastries, ending on the grass.",
    stops: ["Ritual", "Craftsman", "Dandelion", "Tartine", "Mission Dolores Park"],
  },
  {
    slug: "divisadero",
    title: "Divisadero",
    blurb: "Coffee, the famous toast, then deep dish.",
    stops: ["301 Divisadero", "The Mill", "Little Star"],
  },
  {
    slug: "fillmore",
    title: "Fillmore to Lafayette Park",
    blurb: "A bottle and snacks, then sunset in the park.",
    stops: ["Verve Wine", "Lafayette Park"],
  },
  {
    slug: "jackson-square",
    title: "Croissants under the redwoods",
    blurb: "Maison Nico, then a minute's walk to the fountains.",
    stops: ["Maison Nico", "Transamerica Redwood Park"],
  },
];

function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// Coordinates and a display name from an Apple Maps link, or null.
function parseAppleMapsLink(text, href) {
  if (!/^https:\/\/maps\.apple\.com\//.test(href)) return null;
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const ll = url.searchParams.get("ll") || url.searchParams.get("coordinate");
  if (!ll) return null;
  const [lat, lng] = ll.split(",").map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const name = url.searchParams.get("name") || url.searchParams.get("q") || text;
  return { name, linkText: text, url: href, lat, lng, placeId: url.searchParams.get("place-id") || null };
}

// Center and whole-number zoom that fit the points in a map of the given size.
// (Apple answered 400 to spn= on the preview; center and z= work.)
function fit(points, size = "600x360") {
  const [w, h] = size.split("x").map(Number);
  const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  const [minLat, maxLat, minLng, maxLng] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const zx = Math.log2((w * 360) / (Math.max(maxLng - minLng, 1e-6) * 1.4 * 256));
  const zy = Math.log2((h * 2 * Math.PI) / (Math.max(mercY(maxLat) - mercY(minLat), 1e-6) * 1.4 * 256));
  const lat = (Math.atan(Math.sinh((mercY(minLat) + mercY(maxLat)) / 2)) * 180) / Math.PI;
  return {
    center: `${lat.toFixed(5)},${((minLng + maxLng) / 2).toFixed(5)}`,
    z: Math.max(2, Math.min(16, Math.floor(Math.min(zx, zy)))),
  };
}

const point = (p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;

// Apple refuses a snapshot request whose URL is too long (414): 53 pins in one
// map failed on the preview (2026-12-12, about 6,100 characters). Apple doesn't
// publish the limit, so every map stays under a cautious 1,900 characters of
// settings, which leaves room for the key ids and the signature under 2,048.
const MAX_QUERY = 1700;

function queryLength(params) {
  return Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&").length;
}

// Dots for a wide map. Places so close that their dots would overlap anyway
// share one dot, and the grid grows until the request fits under MAX_QUERY.
// Each area keeps its own dots, so colors stay right. On the Bay-wide overview a
// 0.096-degree cell is about 45 pixels, so merged dots still sit where they belong.
function dots(points, base) {
  for (const cell of [0, 0.002, 0.004, 0.008, 0.016, 0.032, 0.048, 0.064, 0.096, 0.128]) {
    const groups = new Map();
    for (const p of points) {
      const key = cell ? `${p.color}|${Math.round(p.lat / cell)}|${Math.round(p.lng / cell)}` : `${p.n}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }
    const merged = [...groups.values()].map((g) => ({
      point: `${(g.reduce((t, p) => t + p.lat, 0) / g.length).toFixed(4)},${(g.reduce((t, p) => t + p.lng, 0) / g.length).toFixed(4)}`,
      color: g[0].color,
      markerStyle: "dot",
    }));
    const params = { ...base, annotations: JSON.stringify(merged) };
    if (queryLength(params) <= MAX_QUERY) return params;
  }
  throw new Error("Map lab: too many dots for one snapshot, even merged");
}

// A snapshot entry: its id carries a hash of its settings, so a changed map gets a
// new image name and old copies in caches never show.
function snapshot(slug, params) {
  if (queryLength(params) > MAX_QUERY) {
    throw new Error(`Map lab: snapshot ${slug} is ${queryLength(params)} characters, over ${MAX_QUERY}`);
  }
  const hash = crypto.createHash("sha1").update(JSON.stringify(params)).digest("hex").slice(0, 8);
  return { id: `${slug}-${hash}`, params };
}

module.exports = function () {
  const lines = fs.readFileSync(SOURCE, "utf8").split("\n");
  const sections = [];
  let current = null;
  let number = 0;

  for (const line of lines) {
    const heading = line.match(/^###\s+(.+)$/);
    if (heading) {
      current = { name: heading[1].trim(), slug: slugify(heading[1]), items: [], places: [] };
      current.color = SECTION_COLORS[current.name] || "868e96";
      sections.push(current);
      continue;
    }
    if (!current || !/^-\s+/.test(line)) continue;

    const body = line.replace(/^-\s+/, "");
    const emoji = (body.match(/^(\S+)\s/) || [])[1] || "";
    const item = { emoji, html: md.renderInline(body), places: [] };
    for (const m of body.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)) {
      const place = parseAppleMapsLink(m[1], m[2]);
      if (!place) continue;
      number += 1;
      Object.assign(place, { n: number, emoji, section: current.name, color: current.color });
      item.places.push(place);
      current.places.push(place);
    }
    current.items.push(item);
  }

  const mapped = sections.filter((s) => s.places.length);
  const places = mapped.flatMap((s) => s.places);
  const snapshots = [];

  // Overview of every place; dots that would overlap at this scale merge.
  const overview = snapshot("overview", dots(places, {
    ...fit(places, "600x400"), size: "600x400", scale: 2, t: "mutedStandard", poi: 0, lang: "en-US",
  }));
  snapshots.push(overview);

  for (const section of mapped) {
    section.tile = snapshot(`section-${section.slug}`, dots(section.places, {
      ...fit(section.places), size: "600x360", scale: 2, t: "mutedStandard", poi: 0, lang: "en-US",
    }));
    snapshots.push(section.tile);

    // One small tile per list line: a close-up for one place, or all of its places.
    section.items.forEach((item, i) => {
      if (!item.places.length) return;
      const area = item.places.length === 1
        ? { center: point(item.places[0]), z: 15 }
        : fit(item.places, "160x160");
      item.tile = snapshot(`item-${section.slug}-${i + 1}`, {
        ...area, size: "160x160", scale: 2, poi: 1, lang: "en-US",
        annotations: JSON.stringify(item.places.map((p) => ({ point: point(p), color: section.color, markerStyle: "dot" }))),
      });
      item.href = item.places[0].url;
      snapshots.push(item.tile);
    });
  }

  const walks = WALKS.map((walk) => {
    const stops = walk.stops.map((key) => {
      const hit = places.find((p) => `${p.name} ${decodeURIComponent(p.url)}`.includes(key));
      if (!hit) throw new Error(`Map lab: no place matches "${key}" in ${walk.slug}`);
      return hit;
    });
    const first = stops[0];
    const last = stops[stops.length - 1];
    const tile = snapshot(`walk-${walk.slug}`, {
      ...fit(stops), size: "600x360", scale: 2, t: "mutedStandard", poi: 1, lang: "en-US",
      annotations: JSON.stringify(stops.map((p, i) => ({ point: point(p), color: SECTION_COLORS.SF, glyphText: String(i + 1), markerStyle: "balloon" }))),
      // Straight dashed lines between stops, in order (not a street route).
      overlays: JSON.stringify([{ points: stops.map(point), strokeColor: SECTION_COLORS.SF, lineWidth: 3, lineDash: [6, 6] }]),
    });
    snapshots.push(tile);
    return {
      ...walk,
      stops,
      tile,
      directions: `https://maps.apple.com/?saddr=${point(first)}&daddr=${point(last)}&dirflg=w`,
    };
  });

  return { sections: mapped, places, overview, walks, snapshots, colors: SECTION_COLORS };
};

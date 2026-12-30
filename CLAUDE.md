# CLAUDE.md

This file provides guidance for AI assistants working with this repository.

## Project Overview

This is **benjaminchait.net**, a personal homepage and blog built with [Eleventy](https://www.11ty.dev/) (Node.js-based static site generator). The site is deployed on [Cloudflare Workers](https://workers.cloudflare.com/) with DNS managed through Cloudflare.

**Repository:** https://github.com/benjaminchait/www
**Live site:** https://benjaminchait.net

**Infrastructure lives in [benjaminchait/www-infra](https://github.com/benjaminchait/www-infra).** This file covers the site itself: content, templates, build, and the Worker code in this repo. Anything that crosses repos or lives outside this one starts in `www-infra`: the Cloudflare account and dashboard settings, domains and DNS, redirect rules, Email Routing, R2, the newsletter Worker, Plausible, other Workers. Start with its `current-state.md`, and record cross-repo decisions in its `decisions.md`.

## Build & Development Commands

```bash
# Install dependencies
npm ci

# Run local development server
npx @11ty/eleventy --serve

# Build the site (outputs to _site/)
npx @11ty/eleventy
```

**Node version:** 24 (specified in `.node-version`)
**Eleventy version:** 3.x (pinned in `package.json`)

## Project Structure

```
eleventy.config.js   # Eleventy configuration (filters, collections, passthrough)
wrangler.jsonc       # Cloudflare Workers configuration (ASSETS + R2 VIDEO bindings)
.github/             # dependabot.yml + workflows/ (GitHub-only; Cloudflare ignores these)
lychee.toml          # Link checker config (used by .github/workflows/links.yml)
src/worker.js        # Cloudflare Worker: mini-maps, R2 video, proxy rules, then static assets
lib/minimaps.js      # Mini-maps on the favorites pages (markdown-it plugin)
_data/site.json      # Site-level variables (title, URL, description)
_includes/           # Nunjucks templates and partials
_posts/              # Blog posts (YYYY-MM-DD-slug.md format)
_posts/_posts.json   # Directory data file (default layout + tags for posts)
_redirects           # Redirect rules (honored by ASSETS binding; simple 301/302 only)
about/               # About section pages and favorites/
assets/
  style.css          # Main stylesheet (single file, ~150 lines)
  img/               # All images (organized by section)
    posts/           # Blog post images (matched by date)
    about/           # About section images
    favicon_io/      # Favicon assets
.well-known/         # Domain verification files
```

### Template Hierarchy

All templates are Nunjucks (`.njk`) files in `_includes/`:

```
default.njk          # Base HTML shell, includes head.njk
  ├── home.njk       # Homepage, includes footer.njk
  ├── page.njk       # Static pages, includes footer.njk
  └── post.njk       # Blog posts with prev/next nav, includes footer.njk
```

## Content Conventions

### Blog Posts

Posts live in `_posts/` with the naming pattern `YYYY-MM-DD-slug.md`.

The directory data file (`_posts/_posts.json`) automatically sets `layout: post.njk` and `tags: posts` for all posts.

**Required front matter:**
```yaml
---
title: "Post Title"
description: "Short description for SEO/social"
published: true
date: YYYY-MM-DDTHH:MM:SS-07:00
permalink: /archives/slug
---
```

**Optional front matter:**
- `ogimage: /assets/img/path/to/image.jpeg` - OpenGraph image for social sharing

### Static Pages

Pages use `layout: page.njk` and include a `permalink` in front matter.

### Images

- Blog post images go in `assets/img/posts/YYYY-MM-DD-slug/`
- Images are sized at **1280px width** (640px layout at 2x for retina)
- Use lowercase filenames with `.jpeg` extension
- Reference images in markdown with inline styles: `![alt text](/path){:style="..."}`

### Newsletter assets

Newsletter assets (images, etc.) are stored in [benjaminchait/newsletter](https://github.com/benjaminchait/newsletter) and served at `benjaminchait.net/assets/newsletter/*` (and legacy `/assets/buttondown/*`) by that repo's own Worker. How requests reach it is documented in `www-infra` (`sites/newsletter.md`). A dashboard Worker route most likely sends them straight there, which would make the newsletter entries in `PROXY_ROUTES` here unused. Don't remove them until that's confirmed.

- Use `/assets/newsletter/` paths in new post content (no existing posts reference `/assets/buttondown/`).
- If the newsletter provider changes, update the `/newsletter` redirect in `_redirects`.

## Styling

The site uses a single, minimal CSS file (`assets/style.css`):
- System font stack (`-apple-system, BlinkMacSystemFont, ...`); no web fonts
- Max width: `42rem` with `2rem` padding, line height `1.6`
- Dark mode support via `@media (prefers-color-scheme: dark)`, with `color-scheme: light dark`
- Link color: `#0068c4` in light mode, `#66b0ff` in dark mode. Text and link colors meet 4.5:1 contrast in both modes; keep that when changing colors.
- Photos have 6px rounded corners and a hairline outline; the memoji (inline `border-radius`) is not dimmed in dark mode
- Dividers (`<hr>`) are a short 3rem rule, not a full-width line
- Classes: `.muted`, `.small`, `.not-muted`, plus `.posts` (archives: title left, date right, hairline rows) and `ul.more-space` (home recent posts, a plain list)
- Photo rows (three images in a paragraph) use `width: calc(33.333% - .4em)` inline so they fill the column

## Deployment

- **CI/Deploy:** Cloudflare Workers CI/CD (auto-builds and deploys on push)
- **PR checks:** `.github/workflows/build.yml` runs `npm ci && npx @11ty/eleventy` on every pull request and push to `main`. Build check only; it does not deploy.
- **Link checking:** `.github/workflows/links.yml` builds the site and runs [lychee](https://lychee.cli.rs) on `_site/`. On pull requests it checks internal links, images, and anchors only (offline, fast; not a required check). Every Monday it also checks external links and opens or updates a single "Broken links report" issue (closed automatically when clean). Config and exclusions (redirect-only and R2-served paths) are in `lychee.toml`. Run locally: `npx @11ty/eleventy && lychee --offline --include-fragments --root-dir "$PWD/_site" './_site/**/*.html'`.
- **Dependency updates:** `.github/dependabot.yml` opens weekly (Monday, Pacific Time) PRs for `npm` and `github-actions`, with minor/patch updates grouped. Major `markdown-it` / `markdown-it-attrs` bumps arrive as separate PRs; upgrade them together and check `{:style=...}` rendering. Dependabot security alerts still open PRs outside this schedule.
- **Build:** `npm ci && npx @11ty/eleventy` (output dir `_site`)
- **Hosting:** Cloudflare Workers (static assets via ASSETS binding; worker entry: `src/worker.js`)
- **Analytics:** Plausible Analytics (privacy-focused), proxied through `src/worker.js`. The proxy only forwards for `benjaminchait.net`; branch and commit previews, the plain `workers.dev` URL and local dev get an inert response, so they don't count as traffic.
- **Our own analytics:** `_includes/count.js`, inline in every page's `<head>`, reports each page view to `/count` on the same site, beside Plausible while the two are compared. `src/worker.js` answers at once and hands it to a private Worker over the `ANALYTICS` service binding (code in `benjaminchait/www-projects`, `analytics/`). It only counts for `benjaminchait.net`, sets no cookie, and stores nothing in the browser. `localStorage.plausible_ignore = "true"` leaves a browser out of both.
- **Mini-maps:** the favorites pages (`about/favorites/favorites.json` sets `minimaps: true`) get a small Apple Maps tile at the right edge of each list line that links a place, in one column whatever the nesting. `lib/minimaps.js` reads the coordinates from each Apple Maps link's `ll=` or `coordinate=` value, so a new place needs only its usual link; a link without coordinates (such as a `maps.apple` short link) gets no map. It writes `/maps/snapshots.json`, and `src/worker.js` serves `/maps/snap/<id>-<light|dark>.png` by signing only those listed requests to Apple Maps Web Snapshots with the Worker secrets `APPLE_MAPS_TEAM_ID`, `APPLE_MAPS_KEY_ID` and `APPLE_MAPS_PRIVATE_KEY`, then caching the image at the edge. Pages run no script and visitors never contact Apple. A line that links several places gets a dot for each (ten at most), zoomed to fit them all; the tile links to the first. Apple refuses long requests (414), so the build fails if a map's settings pass 1,700 characters. A map Apple refuses is logged with Apple's error message in the Worker's logs. Without the secrets, maps show as gray tiles.
- **Video:** `/assets/video/*` is served by `src/worker.js` from the R2 bucket `www-video` (binding `VIDEO`), with Range support. Keys under `originals/` are never served. Responses are cached as immutable, so upload changed files under a new key. Videos are not committed to this repo.
- **Access guard:** `.github/workflows/guard.yml` runs `scripts/access_guard.py live` daily (and when the script changes). With no credentials, `benjaminchait.net` must answer 200 on `/` and 404 on unknown paths, and the Worker's `workers.dev` URL must send you to the Cloudflare Access login, refuse you, or not exist. Preview URLs aren't checked. A red run means the site may be offline or a side door may be open: check Access in the Cloudflare dashboard first. It only alerts; it changes nothing. Python 3 standard library only.
- **Redirects:** Simple redirects in `_redirects` (honored by ASSETS binding, 301/302 only; lines without a code return 302); proxy/rewrite rules in `src/worker.js`
- **DNS:** Cloudflare (custom domain routed to the Worker)
- **History:** Migrated from Netlify to Cloudflare Workers in March 2026. The hosting history, DNS, the Custom Domain and other dashboard settings are recorded in `www-infra` (`decisions.md`, `sites/www.md`).
- **Unknown URLs:** the ASSETS binding returns an empty 404 (`not_found_handling` is `"none"`), so `src/worker.js` swaps in the built 404 page (`/404`) with status 404, which also fires its Plausible `404` event. Keep `not_found_handling` at `"none"`: with `"404-page"`, navigation requests that match no file get `404.html` without running the Worker, which breaks opening `/assets/video/*` directly.

## Key Design Principles

From the project README:

1. **Keep it simple** - bias toward replaceable, non-proprietary technology
2. **Focus on content** - text and images are paramount
3. **Speed is usability** - optimize for performance
4. **Build scalable workflows** - support future image handling
5. **Work in public** - transparent and shareable

## Dependencies

| Package | Purpose |
|---------|---------|
| `@11ty/eleventy` 3.x | Static site generator |
| `markdown-it` | Markdown processing |
| `markdown-it-attrs` | Kramdown-style `{:style="..."}` attribute syntax |
| `luxon` | Date formatting with timezone support |

## Important Files

- `eleventy.config.js` - Filters, collections, passthrough copies, markdown config
- `wrangler.jsonc` - Cloudflare Workers configuration (entry point, ASSETS and R2 `VIDEO` bindings)
- `.github/dependabot.yml` - Dependabot version-update schedule and grouping
- `.github/workflows/build.yml` - PR/`main` build check
- `.github/workflows/links.yml` - Internal link check on PRs; weekly external link report
- `.github/workflows/guard.yml`, `scripts/access_guard.py` - Daily check that the site is public and the `workers.dev` URL is behind Access
- `lychee.toml` - Link checker settings and exclusions
- `.github/workflows/dependabot-auto-merge.yml` - Enables auto-merge on Dependabot npm patch/minor PRs (needs repo auto-merge on and `build` as a required check on `main`)
- `_includes/count.js` - Our own page counter, inlined by `head.njk`
- `src/worker.js` - Cloudflare Worker: page counts (`/count`), mini-map images, R2 video, proxy rules (Plausible, newsletter), then falls through to ASSETS
- `lib/minimaps.js` - Markdown plugin that adds the favorites pages' mini-maps and writes `/maps/snapshots.json`
- `_data/site.json` - Site title, URL, description, social usernames
- `_posts/_posts.json` - Default layout and tags for all blog posts
- `_redirects` - 70+ redirect rules (legacy URLs, simple 301/302 redirects; honored by ASSETS binding)
- `robots.txt` - Blocks AI crawlers (GPTBot, ClaudeBot, etc.) while allowing standard crawlers
- `feed.njk` - RSS feed template
- `.well-known/security.txt` - Security contact information

## Dates and Timestamps

Always use Pacific Time (`America/Los_Angeles`) for any dates or timestamps. Post dates use ISO 8601 format with timezone offset (e.g., `2024-01-15T12:00:00-07:00`).

## Things to Avoid

- Do not add JavaScript beyond the two analytics scripts (Plausible's snippet and `_includes/count.js`)
- Do not introduce CSS frameworks or preprocessors; the site uses a single minimal CSS file
- Do not change the permalink structure for existing posts (many redirects depend on `/archives/slug`)
- Do not commit large unoptimized images; resize to 1280px width first
- Do not add npm packages without strong justification; simplicity is a core principle
- Do not add TODO lists, plans, or decision logs; this repo is public. Open work is tracked in `www-infra` (`TODO.md`) and decisions in its `decisions.md`.

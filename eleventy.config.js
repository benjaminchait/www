const { DateTime } = require("luxon");
const markdownIt = require("markdown-it");
const markdownItAttrs = require("markdown-it-attrs");
const site = require("./_data/site.json");

module.exports = function (eleventyConfig) {
  // Markdown: use markdown-it with attrs plugin for kramdown-style {:style="..."} syntax
  const md = markdownIt({ html: true, breaks: false, linkify: false });
  md.use(markdownItAttrs, {
    leftDelimiter: "{:",
    rightDelimiter: "}",
  });
  eleventyConfig.setLibrary("md", md);

  // Mini-maps on pages with `minimaps: true` (the favorites pages): small Apple
  // Maps images drawn from each page's own Apple Maps links. See lib/minimaps.js.
  require("./lib/minimaps.js")(eleventyConfig, md);

  // --- Filters ---

  // Date formatting: "1 January 2024"
  eleventyConfig.addFilter("dateFormat", (date) => {
    return DateTime.fromJSDate(new Date(date), { zone: "America/Los_Angeles" }).toFormat("d MMMM yyyy");
  });

  // Date formatting for RSS: "Mon, 01 Jan 2024 12:00:00 -0700"
  eleventyConfig.addFilter("dateRfc822", (date) => {
    return DateTime.fromJSDate(new Date(date), { zone: "America/Los_Angeles" }).toFormat("ccc, dd MMM yyyy HH:mm:ss ZZZ");
  });

  // Date formatting: "2024.01.01"
  eleventyConfig.addFilter("dateDotFormat", (date) => {
    return DateTime.fromJSDate(new Date(date), { zone: "America/Los_Angeles" }).toFormat("yyyy.MM.dd");
  });

  // Date formatting for colophon "now": "16 March 2026 14:30"
  eleventyConfig.addFilter("dateNow", () => {
    return DateTime.now().setZone("America/Los_Angeles").toFormat("d MMMM yyyy HH:mm");
  });

  // Strip HTML tags
  eleventyConfig.addFilter("stripHtml", (str) => {
    if (!str) return "";
    return str.replace(/<[^>]+>/g, "");
  });

  // Normalize whitespace
  eleventyConfig.addFilter("normalizeWhitespace", (str) => {
    if (!str) return "";
    return str.replace(/\s+/g, " ").trim();
  });

  // XML escape
  eleventyConfig.addFilter("xmlEscape", (str) => {
    if (!str) return "";
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  });

  // Strip trailing slash or .html extension from a URL (unless it's the root "/")
  eleventyConfig.addFilter("stripTrailingSlash", (url) => {
    if (!url || url === "/") return url;
    return url.replace(/\/$/, "").replace(/\.html$/, "");
  });

  // --- Collections ---

  // Posts collection: all files in _posts/, sorted by date ascending
  eleventyConfig.addCollection("posts", function (collectionApi) {
    return collectionApi
      .getFilteredByGlob("_posts/*.md")
      .filter((item) => item.data.published !== false)
      .sort((a, b) => a.date - b.date);
  });

  // --- Passthrough copies ---
  eleventyConfig.addPassthroughCopy("assets");
  eleventyConfig.addPassthroughCopy("_redirects");
  eleventyConfig.addPassthroughCopy(".well-known");
  eleventyConfig.addPassthroughCopy("robots.txt");
  eleventyConfig.addPassthroughCopy("keybase.txt");
  eleventyConfig.addPassthroughCopy("waybackverify.txt");
  eleventyConfig.addPassthroughCopy("about/imessage-contact-key-verification.txt");
  // Tells Wrangler which files in _site never to upload (working notes, OS files)
  eleventyConfig.addPassthroughCopy(".assetsignore");

  // --- Handle published: false ---
  // Prevent unpublished content from being written
  eleventyConfig.addGlobalData("eleventyComputed", {
    eleventyExcludeFromCollections: (data) => {
      if (data.published === false) return true;
      return data.eleventyExcludeFromCollections;
    },
    permalink: (data) => {
      if (data.published === false) return false;
      // Add .html extension to permalinks without file extensions (outputs slug.html, not slug/index.html)
      if (data.permalink && typeof data.permalink === "string" && !data.permalink.match(/\.\w+$/) && !data.permalink.endsWith("/")) {
        return data.permalink + ".html";
      }
      return data.permalink;
    },
  });

  // --- Outbound link referrer tagging ---
  // Appends ref=<hostname> to external links (à la birchtree.me) so referrers show where traffic came from.
  const siteHostname = new URL(site.url).hostname;

  eleventyConfig.addTransform("outboundRefParam", function (content, outputPath) {
    if (!outputPath || !outputPath.endsWith(".html")) return content;

    return content.replace(/(<a\s[^>]*\bhref=")([^"]*)(")/gi, (match, pre, rawHref, post) => {
      const href = rawHref
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">");

      let url;
      try {
        url = new URL(href);
      } catch {
        return match; // relative or non-absolute href (internal links, anchors, etc.)
      }

      if (url.protocol !== "http:" && url.protocol !== "https:") return match;
      if (url.hostname === siteHostname) return match;
      // Wayback URLs embed the archived address; an added query string would point at an uncaptured page.
      if (url.hostname === "web.archive.org") return match;
      if (url.searchParams.has("ref")) return match;

      url.searchParams.set("ref", siteHostname);
      return pre + url.toString().replace(/&/g, "&amp;") + post;
    });
  });

  // --- Sitemap: exclude pages with sitemap: false ---
  eleventyConfig.addCollection("sitemap", function (collectionApi) {
    return collectionApi.getAll().filter((item) => {
      return item.data.published !== false && item.data.sitemap !== false;
    });
  });

  return {
    dir: {
      input: ".",
      includes: "_includes",
      data: "_data",
      output: "_site",
    },
    markdownTemplateEngine: "njk",
    htmlTemplateEngine: "njk",
    templateFormats: ["md", "njk", "html"],
  };
};

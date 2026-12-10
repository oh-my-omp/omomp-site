import { readdir, readFile } from "node:fs/promises";
import { extname, join, posix, relative, sep } from "node:path";
import { z } from "astro/zod";

export type Lang = "en" | "zh";

export interface SiteConfig {
  readonly origin: string;
  readonly base: string;
}

export type SiteFile = { readonly kind: "text"; readonly text: string } | { readonly kind: "binary" };

export type Site = ReadonlyMap<string, SiteFile>;

export interface Ref {
  readonly url: string;
  readonly hreflang: boolean;
}

export interface Page {
  readonly file: string;
  readonly route: string;
  readonly lang: Lang;
  readonly htmlLang: string | undefined;
  readonly title: string;
  readonly description: string | undefined;
  readonly canonical: string | undefined;
  readonly visibleText: string;
  readonly ids: ReadonlySet<string>;
  readonly refs: readonly Ref[];
}

export type Violation =
  | { readonly kind: "missing-page"; readonly route: string }
  | { readonly kind: "unexpected-page"; readonly route: string }
  | { readonly kind: "missing-translation"; readonly route: string; readonly twin: string }
  | { readonly kind: "broken-link"; readonly from: string; readonly url: string }
  | { readonly kind: "missing-fragment"; readonly from: string; readonly url: string }
  | { readonly kind: "outside-base"; readonly from: string; readonly url: string }
  | { readonly kind: "no-trailing-slash"; readonly from: string; readonly url: string }
  | { readonly kind: "cross-language-link"; readonly from: string; readonly url: string }
  | { readonly kind: "wrong-html-lang"; readonly route: string; readonly expected: string; readonly actual: string | undefined }
  | { readonly kind: "missing-metadata"; readonly route: string; readonly field: "title" | "description" }
  | { readonly kind: "wrong-canonical"; readonly route: string; readonly expected: string; readonly actual: string | undefined }
  | { readonly kind: "empty-page"; readonly route: string }
  | { readonly kind: "legacy-reference"; readonly file: string; readonly token: string }
  | { readonly kind: "unknown-repo"; readonly file: string; readonly repo: string };

type Target =
  | { readonly kind: "elsewhere" }
  | { readonly kind: "fragment"; readonly id: string }
  | { readonly kind: "outside-base" }
  | { readonly kind: "no-trailing-slash" }
  | { readonly kind: "file"; readonly file: string; readonly id: string | undefined };

export const legacyTokens: ReadonlyArray<{ readonly token: string; readonly replacedBy: string }> = [
  { token: "session://", replacedBy: "sessions://" },
  { token: "tool://", replacedBy: "help://" },
  { token: "todo://", replacedBy: "the todo tool" },
  { token: "xd://", replacedBy: "help:// topics" },
  { token: "omp-unified-exec", replacedBy: "omp-actual-terminal" },
  { token: "omp-codex-image-gen", replacedBy: "nothing; the repository is archived" },
  { token: "omp-ask-more", replacedBy: "omp-ask-ng" },
  { token: "omp-todo-more", replacedBy: "omp-todo-ng" },
  { token: "omp-subagent-more", replacedBy: "omp-subagent-ng" },
];

const htmlLangOf: Readonly<Record<Lang, string>> = { en: "en", zh: "zh-CN" };
const textExtensions: Readonly<Record<string, true>> = { ".html": true, ".css": true, ".js": true, ".mjs": true, ".svg": true, ".xml": true, ".txt": true, ".json": true, ".webmanifest": true };
const urlAttributes: Readonly<Record<string, true>> = { href: true, src: true, poster: true, "component-url": true, "renderer-url": true, "before-hydration-url": true };
const namedEntities: Readonly<Record<string, string>> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

const astroConfig = z.object({ site: z.url(), base: z.string().startsWith("/"), trailingSlash: z.literal("always") });

export function siteConfigOf(config: unknown): SiteConfig {
  const { site, base } = astroConfig.parse(config);
  return { origin: new URL(site).origin, base: base.endsWith("/") ? base : `${base}/` };
}

export async function loadSite(dir: string): Promise<Site> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch((cause: unknown) => {
    throw new Error(`${dir} has no build output; run \`bun run build\` first`, { cause });
  });
  const site = new Map<string, SiteFile>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const file = relative(dir, full).split(sep).join("/");
    site.set(file, textExtensions[extname(entry.name)] === true ? { kind: "text", text: await readFile(full, "utf8") } : { kind: "binary" });
  }
  return site;
}

export function routeOf(file: string): string {
  return `/${file}`.replace(/index\.html$/, "");
}

export function langOf(route: string): Lang {
  return route === "/zh/" || route.startsWith("/zh/") ? "zh" : "en";
}

export function twinOf(route: string): string {
  return langOf(route) === "zh" ? route.slice("/zh".length) : `/zh${route}`;
}

export function sourceRoutes(pageFiles: readonly string[], params: ReadonlyMap<string, readonly string[]>): string[] {
  const routes = pageFiles.flatMap((file) => {
    const segments = file.replace(/\.astro$/, "").split("/");
    if (segments.at(-1) === "index") segments.pop();
    return segments.reduce<string[][]>(
      (prefixes, segment) => {
        const param = /^\[(.+)\]$/.exec(segment)?.[1];
        if (param === undefined) return prefixes.map((prefix) => [...prefix, segment]);
        const values = params.get(param);
        if (values === undefined) throw new Error(`src/pages/${file}: no data source for route parameter [${param}]`);
        return prefixes.flatMap((prefix) => values.map((value) => [...prefix, value]));
      },
      [[]],
    );
  });
  return routes.map((segments) => (segments.length === 0 ? "/" : `/${segments.join("/")}/`)).sort();
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (/^#x/i.test(code)) return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
    if (code.startsWith("#")) return String.fromCodePoint(Number(code.slice(1)));
    return namedEntities[code] ?? entity;
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

function cssUrls(css: string): string[] {
  return [...css.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)].flatMap((match) => (match[2] === undefined ? [] : [match[2].trim()]));
}

export function parsePage(file: string, html: string, config: SiteConfig): Page {
  const route = routeOf(file);
  const propsUrl = new RegExp(`"((?:${escapeRegExp(config.origin)})?${escapeRegExp(config.base)}[^"]*)"`, "g");
  const head: { htmlLang: string | undefined; description: string | undefined; canonical: string | undefined } = {
    htmlLang: undefined,
    description: undefined,
    canonical: undefined,
  };
  const ids = new Set<string>();
  const refs: Ref[] = [];
  let title = "";
  let visibleText = "";
  let rawDepth = 0;
  new HTMLRewriter()
    .on("html", {
      element(el) {
        head.htmlLang = el.getAttribute("lang") ?? undefined;
      },
    })
    .on("title", {
      text(chunk) {
        title += chunk.text;
      },
    })
    .on('meta[name="description"]', {
      element(el) {
        head.description = decodeEntities(el.getAttribute("content") ?? "");
      },
    })
    .on('link[rel="canonical"]', {
      element(el) {
        head.canonical = decodeEntities(el.getAttribute("href") ?? "");
      },
    })
    .on("main script, main style, main template", {
      element(el) {
        rawDepth++;
        el.onEndTag(() => {
          rawDepth--;
        });
      },
    })
    .on("main", {
      text(chunk) {
        if (rawDepth === 0) visibleText += chunk.text;
      },
    })
    .on("style", {
      text(chunk) {
        for (const url of cssUrls(chunk.text)) refs.push({ url, hreflang: false });
      },
    })
    .on("*", {
      element(el) {
        const hreflang = el.hasAttribute("hreflang");
        for (const [name, raw] of el.attributes) {
          const value = decodeEntities(raw);
          if (name === "id") ids.add(value);
          else if (urlAttributes[name] === true) refs.push({ url: value, hreflang });
          else if (name === "srcset")
            for (const candidate of value.split(",")) {
              const url = candidate.trim().split(/\s+/)[0];
              if (url) refs.push({ url, hreflang });
            }
          else if (name === "props")
            for (const match of value.matchAll(propsUrl)) {
              if (match[1] !== undefined) refs.push({ url: match[1], hreflang });
            }
          else if (name === "style") for (const url of cssUrls(value)) refs.push({ url, hreflang });
        }
      },
    })
    .transform(html);
  return {
    file,
    route,
    lang: langOf(route),
    ...head,
    title: decodeEntities(title).trim(),
    visibleText: decodeEntities(visibleText).replace(/\s+/g, " ").trim(),
    ids,
    refs,
  };
}

export function parsePages(site: Site, config: SiteConfig): Map<string, Page> {
  const pages = new Map<string, Page>();
  for (const [file, content] of site) {
    if (content.kind === "text" && file.endsWith(".html")) pages.set(file, parsePage(file, content.text, config));
  }
  return pages;
}

function resolve(url: string, from: string, config: SiteConfig): Target {
  if (url.startsWith("#")) return { kind: "fragment", id: decodeURIComponent(url.slice(1)) };
  const target = new URL(url, `${config.origin}${config.base}${from}`);
  if (target.origin !== config.origin) return { kind: "elsewhere" };
  const path = decodeURIComponent(target.pathname);
  if (!path.startsWith(config.base)) return { kind: "outside-base" };
  const rest = path.slice(config.base.length);
  const id = target.hash === "" ? undefined : decodeURIComponent(target.hash.slice(1));
  if (rest === "" || rest.endsWith("/")) return { kind: "file", file: `${rest}index.html`, id };
  if (posix.extname(rest) === "") return { kind: "no-trailing-slash" };
  return { kind: "file", file: rest, id };
}

function unique(violations: readonly Violation[]): Violation[] {
  const seen = new Set<string>();
  return violations.filter((violation) => {
    const key = JSON.stringify(violation);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function routeViolations(pages: ReadonlyMap<string, Page>, expected: readonly string[]): Violation[] {
  const built = new Set([...pages.values()].map((page) => page.route));
  return [
    ...expected.filter((route) => !built.has(route)).map((route): Violation => ({ kind: "missing-page", route })),
    ...[...built].filter((route) => !expected.includes(route)).map((route): Violation => ({ kind: "unexpected-page", route })),
    ...[...built]
      .filter((route) => !built.has(twinOf(route)))
      .map((route): Violation => ({ kind: "missing-translation", route, twin: twinOf(route) })),
  ];
}

export function linkViolations(site: Site, pages: ReadonlyMap<string, Page>, config: SiteConfig): Violation[] {
  const violations: Violation[] = [];
  const check = (from: string, url: string, ids: ReadonlySet<string> | undefined) => {
    const target = resolve(url, from, config);
    switch (target.kind) {
      case "elsewhere":
        return;
      case "fragment":
        if (!ids?.has(target.id)) violations.push({ kind: "missing-fragment", from, url });
        return;
      case "outside-base":
        violations.push({ kind: "outside-base", from, url });
        return;
      case "no-trailing-slash":
        violations.push({ kind: "no-trailing-slash", from, url });
        return;
      case "file": {
        if (!site.has(target.file)) violations.push({ kind: "broken-link", from, url });
        else if (target.id !== undefined && !pages.get(target.file)?.ids.has(target.id) && target.file.endsWith(".html"))
          violations.push({ kind: "missing-fragment", from, url });
        return;
      }
    }
  };
  for (const page of pages.values()) for (const ref of page.refs) check(page.file, ref.url, page.ids);
  for (const [file, content] of site) {
    if (content.kind !== "text") continue;
    if (file.endsWith(".css")) for (const url of cssUrls(content.text)) check(file, url, undefined);
    if (file.endsWith(".js"))
      for (const match of content.text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
        if (match[1] !== undefined) check(file, match[1], undefined);
      }
  }
  return unique(violations);
}

export function languageViolations(pages: ReadonlyMap<string, Page>, config: SiteConfig): Violation[] {
  const violations: Violation[] = [];
  for (const page of pages.values()) {
    for (const ref of page.refs) {
      if (ref.hreflang) continue;
      const target = resolve(ref.url, page.file, config);
      if (target.kind !== "file" || !target.file.endsWith(".html")) continue;
      if (langOf(routeOf(target.file)) !== page.lang) violations.push({ kind: "cross-language-link", from: page.file, url: ref.url });
    }
  }
  return unique(violations);
}

export function pageViolations(pages: ReadonlyMap<string, Page>, config: SiteConfig): Violation[] {
  return [...pages.values()].flatMap((page): Violation[] => {
    const canonical = `${config.origin}${config.base.slice(0, -1)}${page.route}`;
    return [
      ...(page.htmlLang === htmlLangOf[page.lang] ? [] : [{ kind: "wrong-html-lang", route: page.route, expected: htmlLangOf[page.lang], actual: page.htmlLang } as const]),
      ...(page.title === "" ? [{ kind: "missing-metadata", route: page.route, field: "title" } as const] : []),
      ...(page.description?.trim() ? [] : [{ kind: "missing-metadata", route: page.route, field: "description" } as const]),
      ...(page.canonical === canonical ? [] : [{ kind: "wrong-canonical", route: page.route, expected: canonical, actual: page.canonical } as const]),
      ...(page.visibleText === "" ? [{ kind: "empty-page", route: page.route } as const] : []),
    ];
  });
}

export function legacyViolations(site: Site): Violation[] {
  const violations: Violation[] = [];
  for (const [file, content] of site) {
    if (content.kind !== "text") continue;
    for (const { token } of legacyTokens) if (content.text.includes(token)) violations.push({ kind: "legacy-reference", file, token });
  }
  return violations;
}

export function orgRepoViolations(site: Site, org: string, repos: ReadonlySet<string>): Violation[] {
  const pattern = new RegExp(`${escapeRegExp(org)}/([A-Za-z0-9._-]+)`, "g");
  const violations: Violation[] = [];
  for (const [file, content] of site) {
    if (content.kind !== "text") continue;
    for (const match of content.text.matchAll(pattern)) {
      const repo = match[1]?.replace(/\.git$/, "");
      if (repo !== undefined && !repos.has(repo)) violations.push({ kind: "unknown-repo", file, repo });
    }
  }
  return unique(violations);
}

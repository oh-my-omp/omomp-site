import { afterAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import { z } from "astro/zod";
import astroConfig from "../astro.config.mjs";
import { repos } from "../src/data/repos";
import { org } from "../src/ui";
import {
  languageViolations,
  legacyViolations,
  linkViolations,
  loadSite,
  orgRepoViolations,
  pageViolations,
  parsePages,
  routeViolations,
  siteConfigOf,
  sourceRoutes,
  type Site,
} from "./support/dist";

const root = join(import.meta.dir, "..");
const config = siteConfigOf(astroConfig);
const site = await loadSite(join(root, "dist"));
const pages = parsePages(site, config);
const repoNames = new Set(repos.map((repo) => repo.name));

const routeData = { seam: "src/data/seams.yaml", product: "src/data/products.yaml" } as const;
const yamlRecord = z.record(z.string(), z.unknown());
const routeParams = new Map<string, string[]>();
for (const [param, file] of Object.entries(routeData)) {
  routeParams.set(param, Object.keys(yamlRecord.parse(Bun.YAML.parse(await Bun.file(join(root, file)).text()))));
}
const routes = sourceRoutes(await Array.fromAsync(new Bun.Glob("**/*.astro").scan({ cwd: join(root, "src/pages") })), routeParams);

const tamper = (file: string, edit: (text: string) => string): Site => {
  const current = site.get(file);
  if (current?.kind !== "text") throw new Error(`dist/${file} is not a text file`);
  const text = edit(current.text);
  if (text === current.text) throw new Error(`tampering dist/${file} changed nothing`);
  return new Map([...site, [file, { kind: "text", text }]]);
};

describe("built site in dist/", () => {
  test("every route from src/pages and its data is built with its en/zh twin, and nothing else", () => {
    expect(routeViolations(pages, routes)).toEqual([]);
  });

  test("internal links, assets, fragments, CSS url() and JS chunk imports resolve under the base path", () => {
    expect(linkViolations(site, pages, config)).toEqual([]);
  });

  test("every page carries its language, title, description, canonical URL and visible content", () => {
    expect(pageViolations(pages, config)).toEqual([]);
  });

  test("links stay in the page language except hreflang switches", () => {
    expect(languageViolations(pages, config)).toEqual([]);
  });

  test("no legacy plugin names or URL schemes remain", () => {
    expect(legacyViolations(site)).toEqual([]);
  });

  test("links into the GitHub org name repositories listed in src/data/repos.ts", () => {
    expect(orgRepoViolations(site, org, repoNames)).toEqual([]);
  });
});

describe("oracles reject tampered output", () => {
  const scratch: string[] = [];
  afterAll(async () => {
    for (const dir of scratch) await rm(dir, { recursive: true, force: true });
  });

  test("a page deleted from a copy of dist/ is reported missing, untranslated and as a broken link", async () => {
    const dir = await mkdtemp("/tmp/omomp-site-dist-");
    scratch.push(dir);
    await cp(join(root, "dist"), dir, { recursive: true });
    await rm(join(dir, "products/playbooks/index.html"));
    const tamperedSite = await loadSite(dir);
    const tamperedPages = parsePages(tamperedSite, config);
    expect(routeViolations(tamperedPages, routes)).toEqual([
      { kind: "missing-page", route: "/products/playbooks/" },
      { kind: "missing-translation", route: "/zh/products/playbooks/", twin: "/products/playbooks/" },
    ]);
    expect(linkViolations(tamperedSite, tamperedPages, config)).toContainEqual({
      kind: "broken-link",
      from: "products/remote-build/index.html",
      url: "/omomp-site/products/playbooks/",
    });
  });

  test("a page the sources do not produce is reported as unexpected and untranslated", () => {
    const stale = site.get("index.html");
    if (stale === undefined) throw new Error("dist/index.html is missing");
    const tampered = new Map([...site, ["old/index.html", stale]]);
    expect(routeViolations(parsePages(tampered, config), routes)).toEqual([
      { kind: "unexpected-page", route: "/old/" },
      { kind: "missing-translation", route: "/old/", twin: "/zh/old/" },
    ]);
  });

  test("links outside the base path, without a trailing slash, to a missing fragment or to a missing asset are reported", () => {
    const tampered = tamper("index.html", (html) =>
      html.replace(
        "</main>",
        '<a href="/products/playbooks/">a</a><a href="/omomp-site/defaults">b</a><a href="/omomp-site/principles/#missing">c</a><a href="#nowhere">d</a><img src="/omomp-site/_astro/gone.png" alt=""></main>',
      ),
    );
    expect(linkViolations(tampered, parsePages(tampered, config), config)).toEqual([
      { kind: "outside-base", from: "index.html", url: "/products/playbooks/" },
      { kind: "no-trailing-slash", from: "index.html", url: "/omomp-site/defaults" },
      { kind: "missing-fragment", from: "index.html", url: "/omomp-site/principles/#missing" },
      { kind: "missing-fragment", from: "index.html", url: "#nowhere" },
      { kind: "broken-link", from: "index.html", url: "/omomp-site/_astro/gone.png" },
    ]);
  });

  test("a font missing behind CSS url() and a chunk missing behind a JS import are reported", () => {
    const firstReference = (extension: string, pattern: RegExp): readonly [string, string] => {
      for (const [file, content] of site) {
        const url = content.kind === "text" && file.endsWith(extension) ? pattern.exec(content.text)?.[1] : undefined;
        if (url !== undefined) return [file, url];
      }
      throw new Error(`no ${extension} file in dist/ matches ${pattern}`);
    };
    const [css, font] = firstReference(".css", /url\((\/[^)]+\.woff2)\)/);
    const [js, chunk] = firstReference(".js", /from\s*"(\.\/[^"]+\.js)"/);
    const tampered = new Map(site);
    tampered.delete(font.slice(config.base.length));
    tampered.delete(posix.join(posix.dirname(js), chunk));
    const violations = linkViolations(tampered, pages, config);
    expect(violations).toContainEqual({ kind: "broken-link", from: css, url: font });
    expect(violations).toContainEqual({ kind: "broken-link", from: js, url: chunk });
  });

  test("a page with the wrong lang, no description or an empty main is reported", () => {
    const tampered = tamper("defaults/index.html", (html) =>
      html
        .replace('<html lang="en"', '<html lang="zh-CN"')
        .replace(/<meta name="description"[^>]*>/, "")
        .replace(/(<main[^>]*>)[\s\S]*<\/main>/, "$1 </main>"),
    );
    expect(pageViolations(parsePages(tampered, config), config)).toEqual([
      { kind: "wrong-html-lang", route: "/defaults/", expected: "en", actual: "zh-CN" },
      { kind: "missing-metadata", route: "/defaults/", field: "description" },
      { kind: "empty-page", route: "/defaults/" },
    ]);
  });

  test("a zh page linking to an en page is reported while its hreflang language switch is not", () => {
    const tampered = tamper("zh/index.html", (html) => html.replace("</main>", '<a href="/omomp-site/defaults/">x</a></main>'));
    expect(languageViolations(parsePages(tampered, config), config)).toEqual([
      { kind: "cross-language-link", from: "zh/index.html", url: "/omomp-site/defaults/" },
    ]);
  });

  test("a legacy URL scheme, a renamed plugin and a repository outside the catalog are reported", () => {
    const tampered = tamper("lifeline/delivery/index.html", (html) =>
      html.replace("sessions://", "session://").replace(`${org}/omp-sessions`, `${org}/omp-unified-exec`),
    );
    expect(legacyViolations(tampered)).toEqual([
      { kind: "legacy-reference", file: "lifeline/delivery/index.html", token: "session://" },
      { kind: "legacy-reference", file: "lifeline/delivery/index.html", token: "omp-unified-exec" },
    ]);
    expect(orgRepoViolations(tampered, org, repoNames)).toEqual([
      { kind: "unknown-repo", file: "lifeline/delivery/index.html", repo: "omp-unified-exec" },
    ]);
  });
});

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "astro/zod";
import { componentArt } from "../src/data/component-art";
import { repos, repoUrl } from "../src/data/repos";
import { scenario } from "../src/data/scenario";
import { ui } from "../src/ui";
import { catalogViolations, translationViolations, type ProductEntry } from "./support/data";

const root = join(import.meta.dir, "..");
const astroRuntimeModules: Readonly<Record<string, true>> = { "i18n.ts": true, "content.config.ts": true };

const modules = new Map<string, Readonly<Record<string, unknown>>>();
for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: join(root, "src") })) {
  if (astroRuntimeModules[file] === true) continue;
  const namespace: Readonly<Record<string, unknown>> = await import(join(root, "src", file));
  modules.set(`src/${file}`, namespace);
}

const productsYaml = z.record(z.string(), z.object({ name: z.string(), repo: z.string() }));
const products = new Map<string, ProductEntry>(
  Object.entries(productsYaml.parse(Bun.YAML.parse(await Bun.file(join(root, "src/data/products.yaml")).text()))),
);

describe("bilingual copy in src modules", () => {
  test("every en/zh pair has the same structure and no blank side", () => {
    expect(translationViolations(modules)).toEqual([]);
  });

  test("a blank side, a missing step or a different art kind is reported, a zh-only gloss is not", () => {
    const tampered = new Map([
      [
        "tampered",
        {
          next: { en: ui.next.en, zh: " " },
          scenario: { en: scenario.en, zh: scenario.zh.slice(1) },
          art: { en: componentArt["delete-guard"].en, zh: componentArt["todo-panel"].zh },
          glossed: componentArt["task-split-check"],
        },
      ],
    ]);
    expect(translationViolations(tampered)).toEqual([
      { kind: "blank-translation", path: "tampered:next" },
      { kind: "translation-shape", path: "tampered:scenario", detail: `en has ${scenario.en.length} items, zh has ${scenario.zh.length - 1}` },
      { kind: "translation-shape", path: "tampered:art", detail: "en kind hook, zh kind panel" },
    ]);
  });
});

describe("product catalog", () => {
  test("src/data/repos.ts and src/data/products.yaml agree on every product", () => {
    expect(catalogViolations(repos, products, repoUrl)).toEqual([]);
  });

  test("a product page pointing elsewhere, a product missing from repos.ts and a product repo without a page are reported", () => {
    const tampered = [
      ...repos.filter((repo) => repo.name !== "omp-remote-build").map((repo) => (repo.name === "omp-playbooks" ? { ...repo, page: "/products/remote-build/" } : repo)),
      { name: "omp-extra", kind: "product" as const, page: "/products/extra/" },
    ];
    expect(catalogViolations(tampered, products, repoUrl)).toEqual([
      { kind: "catalog-mismatch", subject: "products.yaml playbooks", detail: "omp-playbooks links to /products/remote-build/, expected /products/playbooks/" },
      { kind: "catalog-mismatch", subject: "products.yaml remote-build", detail: "omp-remote-build is not in src/data/repos.ts" },
      { kind: "catalog-mismatch", subject: "omp-extra", detail: "kind product without an entry in src/data/products.yaml" },
    ]);
  });
});

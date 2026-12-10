import type { Repo } from "../../src/data/repos";

export type DataViolation =
  | { readonly kind: "blank-translation"; readonly path: string }
  | { readonly kind: "translation-shape"; readonly path: string; readonly detail: string }
  | { readonly kind: "catalog-mismatch"; readonly subject: string; readonly detail: string };

export interface ProductEntry {
  readonly name: string;
  readonly repo: string;
}

const translationAids: Readonly<Record<string, true>> = { gloss: true };

function isTranslationPair(value: object): value is { readonly en: unknown; readonly zh: unknown } {
  const keys = Object.keys(value);
  return !Array.isArray(value) && keys.length === 2 && keys.includes("en") && keys.includes("zh");
}

function compareVariants(en: unknown, zh: unknown, path: string, violations: DataViolation[]): void {
  const shape = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
  if (shape(en) !== shape(zh)) {
    violations.push({ kind: "translation-shape", path, detail: `en is ${shape(en)}, zh is ${shape(zh)}` });
    return;
  }
  const enBlank = typeof en === "string" && en.trim() === "";
  const zhBlank = typeof zh === "string" && zh.trim() === "";
  if (enBlank !== zhBlank) {
    violations.push({ kind: "blank-translation", path });
    return;
  }
  if (Array.isArray(en) && Array.isArray(zh)) {
    if (en.length !== zh.length) {
      violations.push({ kind: "translation-shape", path, detail: `en has ${en.length} items, zh has ${zh.length}` });
      return;
    }
    en.forEach((item: unknown, index) => compareVariants(item, zh[index], `${path}[${index}]`, violations));
    return;
  }
  if (typeof en !== "object" || en === null || typeof zh !== "object" || zh === null) return;
  const enRecord: Readonly<Record<string, unknown>> = { ...en };
  const zhRecord: Readonly<Record<string, unknown>> = { ...zh };
  if (enRecord["kind"] !== zhRecord["kind"]) {
    violations.push({ kind: "translation-shape", path, detail: `en kind ${String(enRecord["kind"])}, zh kind ${String(zhRecord["kind"])}` });
    return;
  }
  const enKeys = Object.keys(enRecord).filter((key) => translationAids[key] !== true).sort();
  const zhKeys = Object.keys(zhRecord).filter((key) => translationAids[key] !== true).sort();
  if (enKeys.join() !== zhKeys.join()) {
    violations.push({ kind: "translation-shape", path, detail: `en keys [${enKeys.join(", ")}], zh keys [${zhKeys.join(", ")}]` });
    return;
  }
  for (const key of enKeys) compareVariants(enRecord[key], zhRecord[key], `${path}.${key}`, violations);
}

export function translationViolations(modules: ReadonlyMap<string, Readonly<Record<string, unknown>>>): DataViolation[] {
  const violations: DataViolation[] = [];
  const visited = new Set<object>();
  const walk = (value: unknown, path: string): void => {
    if (typeof value !== "object" || value === null || visited.has(value)) return;
    visited.add(value);
    if (isTranslationPair(value)) {
      if (typeof value.en === "string" && typeof value.zh === "string") {
        if (value.en.trim() === "" || value.zh.trim() === "") violations.push({ kind: "blank-translation", path });
      } else compareVariants(value.en, value.zh, path, violations);
      return;
    }
    for (const [key, child] of Object.entries(value)) walk(child, Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`);
  };
  for (const [module, exports] of modules) for (const [name, value] of Object.entries(exports)) walk(value, `${module}:${name}`);
  return violations;
}

export function catalogViolations(
  repos: readonly Pick<Repo, "name" | "kind" | "page">[],
  products: ReadonlyMap<string, ProductEntry>,
  repoUrl: (name: string) => string,
): DataViolation[] {
  const violations: DataViolation[] = [];
  const byName = new Map<string, Pick<Repo, "name" | "kind" | "page">>();
  for (const repo of repos) {
    if (byName.has(repo.name)) violations.push({ kind: "catalog-mismatch", subject: repo.name, detail: "listed twice in src/data/repos.ts" });
    byName.set(repo.name, repo);
  }
  for (const [id, product] of products) {
    const subject = `products.yaml ${id}`;
    const repo = byName.get(product.name);
    const page = `/products/${id}/`;
    if (product.repo !== repoUrl(product.name))
      violations.push({ kind: "catalog-mismatch", subject, detail: `repo is ${product.repo}, expected ${repoUrl(product.name)}` });
    if (repo === undefined) violations.push({ kind: "catalog-mismatch", subject, detail: `${product.name} is not in src/data/repos.ts` });
    else if (repo.kind !== "product") violations.push({ kind: "catalog-mismatch", subject, detail: `${product.name} has kind ${repo.kind} in src/data/repos.ts` });
    else if (repo.page !== page) violations.push({ kind: "catalog-mismatch", subject, detail: `${product.name} links to ${repo.page ?? "no page"}, expected ${page}` });
  }
  const productNames = new Set([...products.values()].map((product) => product.name));
  for (const repo of byName.values()) {
    if (repo.kind === "product" && !productNames.has(repo.name))
      violations.push({ kind: "catalog-mismatch", subject: repo.name, detail: "kind product without an entry in src/data/products.yaml" });
  }
  return violations;
}

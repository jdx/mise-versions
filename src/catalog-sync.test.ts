import { test } from "node:test";
import assert from "node:assert/strict";
import { planCatalogRemovals, type ExistingTool } from "./catalog-sync";

function tools(prefix: string, count: number, synced: boolean): ExistingTool[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `${prefix}${i}`,
    metadata_updated_at: synced ? "2026-12-24T00:00:00.000Z" : null,
  }));
}
const names = (list: ExistingTool[]) => new Set(list.map((tool) => tool.name));

test("rows no sync wrote are removed and never block a complete sync", () => {
  const catalog = tools("tool", 100, true);
  const other = tools("other", 1000, false);
  const plan = planCatalogRemovals([...catalog, ...other], names(catalog));
  assert.equal(plan.catalogSize, 100);
  assert.equal(plan.safe, true);
  assert.deepEqual(new Set(plan.remove), names(other));
});

test("a payload with less than 80% of the catalog removes nothing", () => {
  const catalog = tools("tool", 100, true);
  assert.equal(
    planCatalogRemovals(catalog, names(catalog.slice(0, 79))).safe,
    false,
  );
  const plan = planCatalogRemovals(catalog, names(catalog.slice(0, 80)));
  assert.equal(plan.safe, true);
  assert.equal(plan.remove.length, 20);
});

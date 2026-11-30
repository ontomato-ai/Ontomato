import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const assembly = resolve(sourceRoot, "platform-object-types.ts");

function runtimeDependencies(file) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const deps = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    if (!statement.moduleSpecifier || statement.isTypeOnly || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings ?? statement.exportClause;
    if (!statement.importClause?.name && bindings?.elements?.length && bindings.elements.every(item => item.isTypeOnly)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith(".") && !specifier.startsWith("@ontomato/contracts/")) continue;
    const request = specifier.replace(/^@ontomato\/contracts\//u, sourceRoot);
    const { resolvedModule } = ts.resolveModuleName(request, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys);
    assert.ok(resolvedModule, `Unresolved contract import '${specifier}' in ${file}`);
    deps.push(resolvedModule.resolvedFileName);
  }
  return deps;
}

test("the read catalogue can assemble owner declarations without a payload importing the catalogue back", () => {
  const visited = new Set();
  function walk(file, ancestors) {
    if (visited.has(file)) return;
    visited.add(file);
    for (const dependency of runtimeDependencies(file)) {
      const path = [...ancestors, relative(sourceRoot, dependency)];
      assert.notEqual(dependency, assembly, `Read declaration imports its catalogue: ${path.join(" -> ")}`);
      walk(dependency, path);
    }
  }
  walk(assembly, [relative(sourceRoot, assembly)]);
});

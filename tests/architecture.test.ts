// @vitest-environment node
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { COMPACT_LAYOUT_QUERY } from "../src/ui";

const configPath = ts.findConfigFile(process.cwd(), ts.sys.fileExists)!;
const root = dirname(configPath);
const config = ts.readConfigFile(configPath, ts.sys.readFile);
const project = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
const sourcePath = (file: string) => relative(join(root, "src"), file).replaceAll("\\", "/");
const modules = project.fileNames.filter(file => !sourcePath(file).startsWith("../")).map(file => {
  const source = ts.createSourceFile(file, ts.sys.readFile(file)!, ts.ScriptTarget.Latest, true);
  return [sourcePath(file), source] as const;
});

function walk(node: ts.Node, visit: (node: ts.Node) => void) {
  visit(node);
  node.forEachChild(child => walk(child, visit));
}

function moduleReferences(source: ts.SourceFile) {
  const paths: string[] = [];
  walk(source, node => {
    let path: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) path = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) path = node.arguments[0];
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) path = node.argument.literal;
    if (path && ts.isStringLiteralLike(path)) paths.push(path.text);
  });
  return paths;
}

it("finds static, dynamic, and type-only dependencies", () => {
  const source = ts.createSourceFile("fixture.ts", `
    import type { Schema } from "./schema";
    export { Model } from "./model";
    const dialog = import("./dialog");
    type Store = import("./store").Store;
  `, ts.ScriptTarget.Latest);
  expect(moduleReferences(source)).toEqual(["./schema", "./model", "./dialog", "./store"]);
});

it("keeps the frontend module graph acyclic", () => {
  const dependencies = new Map(modules.map(([file]) => [file, new Set<string>()]));
  const resolution = ts.createModuleResolutionCache(root, file => ts.sys.useCaseSensitiveFileNames ? file : file.toLowerCase(), project.options);
  for (const [file, source] of modules) {
    for (const path of moduleReferences(source)) {
      const dependency = ts.resolveModuleName(path, source.fileName, project.options, ts.sys, resolution).resolvedModule;
      if (!dependency) continue;
      const target = sourcePath(dependency.resolvedFileName);
      if (dependencies.has(target)) dependencies.get(file)!.add(target);
    }
  }

  const visited = new Set<string>();
  const path = new Set<string>();
  function visit(file: string) {
    if (path.has(file)) throw new Error(`前端模块循环依赖：${[...path, file].join(" → ")}`);
    if (visited.has(file)) return;
    path.add(file);
    for (const dependency of dependencies.get(file)!) visit(dependency);
    path.delete(file);
    visited.add(file);
  }
  for (const file of dependencies.keys()) visit(file);
});

it("matches the compact navigation styles to the interaction breakpoint", () => {
  const css = ts.sys.readFile(join(root, "src", "mobile.css"))!;
  const block = css.split(/^@media\s+/m).find(block => block.includes(".is-mobile.view-list .workspace"));
  expect(block?.split("{", 1)[0].trim()).toBe(COMPACT_LAYOUT_QUERY);
});

it("routes app snapshot IPC through its adapter", () => {
  const crossings: string[] = [];
  for (const [file, source] of modules) {
    if (file === "native-snapshot.ts") continue;
    walk(source, node => {
      if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
      const [name] = node.arguments;
      if (!name || !ts.isStringLiteralLike(name)) return;
      if ((node.expression.text === "subscribeEvent" && name.text === "relay:event") ||
          (node.expression.text === "command" && name.text === "snapshot")) {
        crossings.push(`${file} → ${name.text}`);
      }
    });
  }
  expect(crossings).toEqual([]);
});

it("routes native workbench IPC through its adapter", () => {
  const workbenchIpc = new Set(["relay:queue", "workbench_snapshot", "save_draft", "queue_enqueue", "queue_remove", "queue_pause", "queue_resume"]);
  const crossings: string[] = [];
  for (const [file, source] of modules) {
    if (file === "native-workbench.ts") continue;
    walk(source, node => {
      if (ts.isStringLiteralLike(node) && workbenchIpc.has(node.text)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        crossings.push(`${file}:${line + 1} ${node.text}`);
      }
    });
  }
  expect(crossings).toEqual([]);
});
it("claims Android launch targets only from the resume adapter", () => {
  const crossings: string[] = [];
  for (const [file, source] of modules) {
    if (file === "android-resume.ts") continue;
    walk(source, node => {
      if (ts.isStringLiteralLike(node) && (node.text === "relay:resume" || node.text === "launchTarget")) {
        crossings.push(`${file} → ${node.text}`);
      }
    });
  }
  expect(crossings).toEqual([]);
});

it("keeps catalog, pagination, and goal reads in their owners", () => {
  const owners = new Map([
    ["relay/projects", "project-catalog.ts"], ["thread/list", "thread-list.ts"], ["skills/list", "skill-catalog.ts"],
    ["thread/turns/list", "thread-history.ts"], ["thread/items/list", "thread-history.ts"], ["thread/items/read", "thread-history.ts"],
    ["thread/search", "thread-history.ts"], ["thread/searchOccurrences", "thread-history.ts"],
    ["model/list", "executor-catalog.ts"], ["app/list", "executor-catalog.ts"], ["mcpServerStatus/list", "executor-catalog.ts"],
    ["thread/goal/get", "thread-goals.ts"], ["relay/pending", "pending-approvals.ts"],
  ]);
  const crossings: string[] = [];
  for (const [file, source] of modules) {
    walk(source, node => {
      if (!ts.isStringLiteralLike(node)) return;
      const owner = owners.get(node.text);
      if (owner && file !== owner) crossings.push(`${file} → ${node.text}`);
    });
  }
  expect(crossings).toEqual([]);
});
it("keeps shared UI and data types independent of native IPC and feature dialogs", () => {
  const platformImports = new Set(["@tauri-apps/api/core", "@tauri-apps/api/event", "@tauri-apps/plugin-clipboard-manager"]);
  const pureState = new Set(["composer-model.ts", "workbench-state.ts"]);
  const independent = new Set(["relay-types.ts", "presentation.ts", "Modal.tsx", "CommandDialog.tsx", ...pureState]);
  const crossings: string[] = [];
  for (const [file, source] of modules) {
    for (const path of moduleReferences(source)) {
      const native = platformImports.has(path) && file !== "api.ts";
      const feature = independent.has(file) && ["./Dialogs", "./api"].includes(path);
      const state = pureState.has(file) && ["react", "./workbench", "./native-workbench", "./conversation-cache"].includes(path);
      if (native || feature || state) crossings.push(`${file} → ${path}`);
    }
  }
  expect(crossings).toEqual([]);
});

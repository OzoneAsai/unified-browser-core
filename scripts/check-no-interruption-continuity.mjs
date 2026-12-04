import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const file = ts.createSourceFile(
  "src/main.ts",
  readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const methods = new Map();
function collect(node) {
  if (ts.isMethodDeclaration(node) && node.name) {
    const name = node.name.getText(file);
    methods.set(name, node.getText(file));
  }
  ts.forEachChild(node, collect);
}
collect(file);
for (const name of [
  "saveCurrentWorkspaceAutomatically",
  "recoverProvenStaleHostWorkspace",
  "decideAutomaticBrowserStartupRestore",
  "initializeLayout",
]) {
  const body = methods.get(name);
  assert.ok(body, `Missing continuity method ${name}`);
  assert.doesNotMatch(body, /new\s+Notice\b|\bconfirmAction\s*\(|\bopenModal\s*\(/,
    `Normal automatic workspace flow ${name} must never interrupt with a confirmation`);
}
assert.match(methods.get("saveCurrentWorkspaceAutomatically"),
  /hostWorkspaceArchive\.archive\(/, "Normal autosaves require durable generations");
assert.match(methods.get("saveCurrentWorkspaceAutomatically"),
  /core\.flush\(/, "The browser state is durably flushed before archiving");
assert.match(methods.get("initializeLayout"),
  /startupBrowserAutoRestoreAllowed/, "Automatic tab restoration must respect state chronology");
assert.match(methods.get("recoverProvenStaleHostWorkspace"),
  /applyProvenAutomaticHostRecovery/, "The only automatic host replay must use the rollback-safe transaction");
assert.match(methods.get("captureSessionCheckpoint"),
  /semanticSessionFingerprint/, "Avoid repeating writes for unchanged browser checkpoints");
assert.doesNotMatch(methods.get("prepareForShutdown"),
  /captureSessionCheckpoint\s*\(/,
  "Shutdown must not treat Obsidian's pop-out/window teardown as intentional tab closure");
assert.match(methods.get("restorePreviousSession"),
  /reveal:\s*notify/, "Background startup tab repair must not steal focus");


const manualCommands = [];
function commands(node) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === "addCommand" && node.arguments.length >= 1
    && ts.isObjectLiteralExpression(node.arguments[0])) {
    const arg = node.arguments[0];
    const id = arg.properties.find((p) => ts.isPropertyAssignment(p)
      && p.name?.getText(file) === "id");
    if (id && ts.isPropertyAssignment(id) && ts.isStringLiteral(id.initializer)) {
      manualCommands.push({ id: id.initializer.text, body: arg.getText(file) });
    }
  }
  ts.forEachChild(node, commands);
}
commands(file);
const recoverCommand = manualCommands.find((x) => x.id === "recover-missing-session-tabs");
assert.ok(recoverCommand, "Explicit fallback recovery command must exist");
assert.doesNotMatch(recoverCommand.body, /\bconfirmAction\s*\(/,
  "Choosing a historical session is already a deliberate act; do not add a second confirmation");

console.log("Prompt-free workspace autosave/startup and single-action recovery contract passed");

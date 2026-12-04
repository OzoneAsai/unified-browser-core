import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const file = ts.createSourceFile("src/main.ts", source, ts.ScriptTarget.Latest, true);

const handlers = [];
function collectQuitHandlers(node) {
  if (ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === "on"
    && node.expression.expression.getText(file) === "this.app.workspace"
    && node.arguments[0]
    && ts.isStringLiteral(node.arguments[0])
    && node.arguments[0].text === "quit") {
    handlers.push(node.arguments[1]);
  }
  ts.forEachChild(node, collectQuitHandlers);
}
collectQuitHandlers(file);
assert.equal(handlers.length, 1, "One explicit Obsidian quit handler is expected");

const body = handlers[0].getText(file);
assert.match(body, /prepareForShutdown\(\)/,
  "The plugin must snapshot its own browser state on shutdown");
assert.match(body, /core\.flush\(\)/,
  "The plugin must flush its own state on shutdown");
assert.match(body, /managedWebviewBackend\.prepareForShutdown\(\)/,
  "The plugin must flush guest sessions on shutdown");
assert.doesNotMatch(body, /requestSaveLayout/,
  "Obsidian must own workspace layout saving on quit, especially with pop-out windows");

console.log("Host-owned workspace quit persistence contract passed");

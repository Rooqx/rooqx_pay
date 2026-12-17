/**
 * Complement dependency-cruiser with syntactic checks on imports and sensitive calls.
 * These are conservative guardrails, not a semantic proof of transactional safety.
 */
import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";

const violations = [];
const core = "packages/core/src/";
const coreTypes = core + "types.ts";
const layers = ["foundation", "infra", "domain", "orchestration", "interfaces"];
const files = function* (dir) {
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, file.name);
    if (file.isDirectory()) yield* files(path);
    else if (/\.[cm]?tsx?$/.test(file.name)) yield path;
  }
};
const report = (source, node, message) => {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  violations.push(`${source.fileName}:${line + 1}: ${message}`);
};
const staticKey = (expression) =>
  ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)
    ? expression.text
    : "";
const callName = (expression) => {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  // Recognize statically named element access (e.g., provider["getRefund"]()); dynamic keys remain out of scope.
  if (ts.isElementAccessExpression(expression)) return staticKey(expression.argumentExpression);
  return "";
};
const resolvesInto = (sourceName, target, prefix) => {
  if (!target.startsWith(".")) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(sourceName), target));
  return resolved === prefix || resolved.startsWith(prefix + "/");
};
const framework = /^(?:express|next|react|react-dom|@nestjs\/[^/]+)(?:\/|$)/;
const protectedWrites = new Set(["markPaymentSucceeded", "mintCheckoutCredits", "mintCheckoutSubscription", "fulfillCheckout", "transitionPaymentToSucceeded"]);
// Documented RFC-005 provider network calls plus legacy names.
// Local webhook verification (parseAndVerifyWebhook) is intentionally excluded because it performs no network I/O.
const httpCalls = new Set([
  "fetch",
  "request",
  "verifyCredentials",
  "initializeCheckout",
  "verifyPayment",
  "createRefund",
  "getRefund",
  "retryRefund",
  "listBanks",
  "syncPlan",
  "getSubscription",
  "cancelSubscription",
  "extendTrial",
  "initializePayment",
  "refundPayment",
  "createSubscription"
]);
for (const dir of ["packages/core/src", "packages/dashboard/src"]) {
  for (const path of files(dir)) {
    const name = relative(process.cwd(), path).split(sep).join("/");
    const source = ts.createSourceFile(name, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const layer = name.startsWith(core) ? layers.indexOf(name.slice(core.length).split("/")[0]) : -1;
    const isDashboard = name.startsWith("packages/dashboard/");
    const isCoreTypes = name === coreTypes;
    const settlement = name.startsWith(core + "domain/settlement/");
    function inspectImport(node, target, typeOnly = false) {
      if (isCoreTypes) {
        report(source, node, "packages/core/src/types.ts must have zero dependencies.");
      }
      if (
        isDashboard &&
        ((target.startsWith("@rooqx-pay/core") && (target !== "@rooqx-pay/core/types" || !typeOnly)) ||
          resolvesInto(name, target, "packages/core"))
      ) {
        report(source, node, "Dashboard may import only types from @rooqx-pay/core/types.");
      }
      if (layer >= 0 && layer < 4 && framework.test(target)) report(source, node, "Framework imports are forbidden in core layers 1–3.");
      if (name.startsWith(core) && /^@rooqx-pay\/core(?:\/|$)/.test(target)) report(source, node, "Core internals must use relative imports; package self-imports can bypass layer checks.");
      if (name.startsWith(core) && (/^@rooqx-pay\/dashboard(?:\/|$)/.test(target) || resolvesInto(name, target, "packages/dashboard"))) {
        report(source, node, "Core cannot depend on dashboard.");
      }
    }
    function visit(node, inTransaction = false) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          inspectImport(node, node.moduleSpecifier.text, !!node.importClause?.isTypeOnly || !!node.isTypeOnly);
        }
      }
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        inspectImport(node, node.argument.literal.text, true);
      }
      if (ts.isCallExpression(node)) {
        const method = callName(node.expression);
        if (!settlement && protectedWrites.has(method)) report(source, node, "Settlement writes must stay inside domain/settlement/.");
        if (inTransaction && httpCalls.has(method)) report(source, node, "Direct provider or HTTP call inside a transaction callback.");
        if ((node.expression.kind === ts.SyntaxKind.ImportKeyword || method === "require") && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
          inspectImport(node, node.arguments[0].text);
        }
        if (method === "transaction") {
          node.arguments.forEach(arg => visit(arg, true));
          visit(node.expression, inTransaction);
          return;
        }
        if (
          method === "execute" &&
          (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression)) &&
          /(?:\.transaction|\[['"`]transaction['"`]\])\s*\(/.test(node.expression.expression.getText(source))
        ) {
          node.arguments.forEach(arg => visit(arg, true));
          visit(node.expression, inTransaction);
          return;
        }
      }
      ts.forEachChild(node, child => visit(child, inTransaction));
    }
    visit(source);
  }
}
if (violations.length) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else console.log("Source architecture guardrails passed.");

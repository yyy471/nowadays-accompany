#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { checkDeclaration } from './check-design-tokens.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const renderer = path.join(here, '../renderer');
const defaultRoot = path.join(renderer, 'src');
const defaultBaseline = path.join(here, 'check-ui-baseline.json');
const require = createRequire(path.join(renderer, 'package.json'));
const ts = require('typescript');
const postcss = require('postcss');
const printer = ts.createPrinter({ removeComments: true });

const specialInputs = new Set(['file', 'hidden', 'range', 'radio', 'color']);
const controlClasses = /\.(?:btn(?:-(?:default|primary|danger|ghost|entry|sm|md))?|ui-(?:button|input|input-checkbox|select|textarea|icon-button|menu-(?:trigger|panel|item)|combobox-options|switch(?:-track|-thumb)?|disclosure-trigger))(?![\w-])/;
const customRoles = new Map([
  ['listbox', 'Select 或 EditableCombobox'],
  ['combobox', 'EditableCombobox'],
  ['menu', 'DropdownMenu'],
]);
const visualProperty = /^(?:appearance|accent-color|background(?:-[\w-]+)?|border(?:-[\w-]+)?|box-shadow|color|font(?:-[\w-]+)?|letter-spacing|line-height|outline(?:-[\w-]+)?|opacity|text-shadow|transition(?:-[\w-]+)?|animation(?:-[\w-]+)?)$/;
const inlineTokenProperty = /^(?:font(?:-[\w-]+)?|border(?:-[\w-]+)?-radius|box-shadow|text-shadow|animation-(?:duration|delay|timing-function)|transition-(?:duration|delay|timing-function))$/;
const inlineColorProperty = /^(?:color|accent-color|background(?:-color)?|border(?:-[\w-]+)?-color|outline-color|fill|stroke)$/;
const cssReset = /^(?:0(?:[a-z%]+)?|none|auto|normal|currentcolor|transparent|inherit|initial|unset|revert(?:-layer)?)$/i;
const semanticToken = /var\(\s*--nd-(?:semantic|component)-[\w-]+\s*\)/g;
const compact = value => value.trim().replace(/\s+/g, ' ');
const relativePath = (root, file) => path.relative(root, file).split(path.sep).join('/');

function jsxAttribute(node, name) {
  return node.attributes.properties.find(prop => ts.isJsxAttribute(prop) && prop.name.getText() === name);
}

function staticText(node) {
  if (node && ts.isJsxExpression(node)) node = node.expression;
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function jsxContext(node) {
  const names = [];
  for (let parent = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
    if ((ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name) {
      names.unshift(parent.name.getText());
    }
  }
  return names.join('/') || '<module>';
}

function controlIdentity(node) {
  const anchorNames = new Set(['type', 'id', 'name', 'className', 'ref', 'role', 'value', 'checked']);
  const attributes = node.attributes.properties.flatMap(prop => {
    if (ts.isJsxSpreadAttribute(prop)) return ['{...}'];
    const name = prop.name.getText();
    if (!anchorNames.has(name)) return [name];
    const literal = staticText(prop.initializer);
    if (literal !== undefined) return [`${name}=${JSON.stringify(literal)}`];
    const expression = prop.initializer?.expression;
    if (expression) return [`${name}={${printer.printNode(ts.EmitHint.Expression, expression, expression.getSourceFile())}}`];
    return [name];
  }).sort();
  const parents = [];
  for (let parent = node.parent; parent && !ts.isFunctionLike(parent) && parents.length < 2; parent = parent.parent) {
    if (!ts.isJsxElement(parent) || parent.openingElement === node) continue;
    const opening = parent.openingElement;
    const anchor = staticText(jsxAttribute(opening, 'className')?.initializer);
    parents.push(`${opening.tagName.getText()}${anchor ? `.${anchor}` : ''}`);
  }
  return [jsxContext(node), parents.reverse().join('>'), node.tagName.getText(), attributes.join(' ')].join(' | ');
}

function underlyingExpression(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function alternatives(node) {
  node = underlyingExpression(node);
  if (ts.isConditionalExpression(node)) return [...alternatives(node.whenTrue), ...alternatives(node.whenFalse)];
  return [node];
}

function inlineVisual(prop, value) {
  const raw = String(value).trim();
  if (cssReset.test(raw)) return false;
  if (checkDeclaration({ prop, value: raw }).length) return true;
  const rest = raw.replace(semanticToken, '').trim();
  if (!rest) return false;
  if (inlineColorProperty.test(prop)) return !/^url\(/i.test(raw);
  if (inlineTokenProperty.test(prop)) {
    if (/-radius$/.test(prop)) return /(?:^|\s)-?\d*\.?\d+(?:px|rem|em)?(?:\s|$)/.test(rest);
    return true;
  }
  return false;
}

function checkInlineStyle(node, add) {
  const style = jsxAttribute(node, 'style')?.initializer?.expression;
  if (!style) return;
  const context = jsxContext(node);
  const tag = node.tagName.getText();
  for (const branch of alternatives(style)) {
    if (!ts.isObjectLiteralExpression(branch)) {
      if (ts.isIdentifier(branch) && branch.text !== 'undefined') {
        add(branch, 'ui/dynamic-style', 'warning', `${context} | ${tag} | style`, '核对动态 style 只承载运行时数据，视觉样式使用 CSS 和语义令牌。');
      }
      continue;
    }
    for (const property of branch.properties) {
      if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) continue;
      const name = ts.isStringLiteralLike(property.name) ? property.name.text : property.name.getText();
      const prop = name.startsWith('--') ? name : name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
      for (const value of alternatives(property.initializer)) {
        if (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value)) {
          if (inlineVisual(prop, value.text)) add(value, 'ui/inline-visual', 'error', `${context} | ${tag} | ${prop}: ${value.text}`, `${name} 使用视觉字面量，请改用语义令牌或共享样式。`);
        } else if (value.kind !== ts.SyntaxKind.NullKeyword && value.getText() !== 'undefined' && (inlineColorProperty.test(prop) || inlineTokenProperty.test(prop))) {
          add(value, 'ui/dynamic-style', 'warning', `${context} | ${tag} | ${prop}`, `核对动态 ${name} 只承载运行时数据，视觉样式使用 CSS 和语义令牌。`);
        }
      }
    }
  }
}

function checkTsx(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const results = [];
  const add = (node, rule, severity, identity, message) => {
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    results.push({ file, line, rule, severity, identity, message });
  };
  const visit = node => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(tree);
      const typeAttr = jsxAttribute(node, 'type');
      const type = staticText(typeAttr?.initializer)?.toLowerCase();
      const role = staticText(jsxAttribute(node, 'role')?.initializer);
      const className = staticText(jsxAttribute(node, 'className')?.initializer);
      const roleSwitch = file === 'pages/Settings.tsx' && tag === 'select' && className === 'config-role-switch';
      let replacement;
      if (tag === 'select') replacement = 'Select';
      if (tag === 'textarea') replacement = 'Textarea';
      if (tag === 'input') {
        replacement = type === 'checkbox' ? (role === 'switch' ? 'Switch' : 'Checkbox') : type === 'search' ? 'SearchInput' : 'Input';
      }
      if (replacement && !(tag === 'input' && specialInputs.has(type))) {
        const message = roleSwitch ? 'DL-228 的角色切换下拉框已登记，新的下拉框请使用 Select。' : `原生 <${tag}> 请替换为 ui/ 里的 ${replacement}。`;
        add(node, 'ui/native-control', 'error', controlIdentity(node), message);
      }
      if (tag === 'button') add(node, 'ui/native-button', 'warning', jsxContext(node), '核对按钮能否复用 Button、IconButton 或其他共享控件。');
      const sharedControl = customRoles.get(role);
      if (sharedControl) add(node, `ui/custom-${role}`, 'warning', jsxContext(node), `核对自建 ${role} 能否复用 ${sharedControl}。`);
      checkInlineStyle(node, add);
    }
    ts.forEachChild(node, visit);
  };
  for (const diagnostic of tree.parseDiagnostics) {
    const line = tree.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1;
    results.push({ file, line, rule: 'ui/parse', severity: 'error', message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ') });
  }
  visit(tree);
  return results;
}

// 将属性选择器及否定/关系测试视为整体。只检查选择器末端实际选中的控件。
function targetsControl(selector) {
  const tokens = selector.match(/\[[^\]]*\]|:[\w-]+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|[^\s>+~:[\]]+|[\s>+~]+|./g) ?? [];
  const combinator = tokens.findLastIndex(token => /^[\s>+~]+$/.test(token));
  return tokens.slice(combinator + 1).some(token => {
    if (/^:(?:is|where|matches)\(/.test(token)) {
      return postcss.list.comma(token.slice(token.indexOf('(') + 1, -1)).some(targetsControl);
    }
    return !token.startsWith('[') && !token.startsWith(':') && controlClasses.test(token);
  });
}

function cssContext(rule) {
  const scope = [];
  for (let parent = rule.parent; parent && parent.type !== 'root'; parent = parent.parent) {
    scope.unshift(parent.type === 'atrule' ? `@${parent.name} ${compact(parent.params)}` : compact(parent.selector));
  }
  return [...scope, compact(rule.selector ?? `@${rule.name} ${rule.params}`)].join(' | ');
}

function checkCss(file, source) {
  const results = [];
  const add = (node, rule, severity, identity, message) => {
    results.push({ file, line: node.source?.start?.line ?? 0, rule, severity, identity, message });
  };
  let stylesheet;
  try {
    stylesheet = postcss.parse(source, { from: file });
  } catch (error) {
    return [{ file, line: error.line ?? 0, rule: 'ui/parse', severity: 'error', message: error.reason ?? error.message }];
  }
  stylesheet.walkRules(rule => {
    if (!rule.selectors.some(targetsControl)) return;
    for (const decl of rule.nodes) {
      if (decl.type !== 'decl' || !visualProperty.test(decl.prop.toLowerCase())) continue;
      add(decl, 'ui/control-reskin', 'error', `${cssContext(rule)} | ${decl.prop}: ${compact(decl.value)}${decl.important ? ' !important' : ''}`, `基础控件的 ${decl.prop} 请在 ui/ 使用共享变体，页面只控制布局。`);
    }
  });
  stylesheet.walkAtRules(/^(?:-webkit-)?keyframes$/i, rule => {
    add(rule, 'ui/page-keyframes', 'warning', cssContext(rule), '核对页面动画能否复用共享动效，并验证减少动效。');
  });
  return results;
}

export function scanSource(file, source) {
  if (file.startsWith('ui/')) return [];
  if (file.endsWith('.tsx')) return checkTsx(file, source);
  if (file.endsWith('.css')) return checkCss(file, source);
  return [];
}

const keyFor = ({ file, rule, identity }) => JSON.stringify([file, rule, identity]);

export function makeBaseline(findings) {
  const counts = new Map();
  for (const finding of findings) {
    if (finding.identity === undefined) continue;
    const key = keyFor(finding);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, count]) => [...JSON.parse(key), count]);
}

export function compareBaseline(findings, baseline) {
  const limits = new Map(baseline.map(([file, rule, identity, count]) => [keyFor({ file, rule, identity }), count]));
  const hits = [];
  const findingsOutsideBaseline = findings.filter(finding => {
    const key = keyFor(finding);
    const remaining = limits.get(key) ?? 0;
    if (!remaining) return true;
    limits.set(key, remaining - 1);
    hits.push(finding);
    return false;
  });
  return { findings: findingsOutsideBaseline, retired: [...limits.values()].reduce((sum, count) => sum + count, 0), retained: makeBaseline(hits) };
}

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules') yield* walk(full);
    if (entry.isFile() && /\.(tsx|css)$/.test(entry.name)) yield full;
  }
}

export function scanTree(root = defaultRoot) {
  return [...walk(root)].sort().flatMap(file => scanSource(relativePath(root, file), fs.readFileSync(file, 'utf8')));
}

export function writeBaseline(file, rows) {
  fs.writeFileSync(file, `[\n${rows.map(row => `  ${JSON.stringify(row)}`).join(',\n')}\n]\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const index = args.indexOf(name);
    return index < 0 ? fallback : path.resolve(args[index + 1]);
  };
  const root = option('--root', defaultRoot);
  const baselineFile = option('--baseline', defaultBaseline);
  if (args.includes('--prune-baseline') && args.includes('--root') && !args.includes('--baseline')) {
    console.error('--prune-baseline 与自定义 --root 同用时，请同时指定 --baseline。');
    process.exit(1);
  }
  const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
  const result = compareBaseline(scanTree(root), baseline);
  if (args.includes('--prune-baseline')) {
    writeBaseline(baselineFile, result.retained);
    result.retired = 0;
  }
  const errors = result.findings.filter(finding => finding.severity === 'error');
  const warnings = result.findings.filter(finding => finding.severity === 'warning');
  if (args.includes('--json')) {
    const output = { errors, warnings, retired: result.retired, baseline: result.retained.length };
    if (args.includes('--list-baseline')) output.baselineEntries = result.retained;
    console.log(JSON.stringify(output, null, 2));
  } else {
    if (args.includes('--list-baseline')) for (const row of result.retained) console.log(JSON.stringify(row));
    for (const finding of [...errors, ...warnings]) console.log(`${finding.file}:${finding.line} ${finding.severity} ${finding.rule} ${finding.message}`);
    if (result.retired) console.log(`有 ${result.retired} 条历史记录已消失。运行 node apps/desktop/scripts/check-ui.mjs --prune-baseline 收紧基线。`);
    console.log(`UI 检查：${errors.length} 项违规，${warnings.length} 项提示，${result.retained.length} 组存量。`);
  }
  process.exitCode = errors.length || result.retired ? 1 : 0;
}

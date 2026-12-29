'use strict';

const fs = require('fs');
const path = require('path');

const CLIENT_LAYERS = Object.freeze(['core', 'services', 'ui', 'features', 'app']);
const CLIENT_LAYER_SET = new Set(CLIENT_LAYERS);
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof',
  'in', 'of', 'new', 'else', 'do', 'yield', 'await',
]);
const GLOBAL_ACCESS_PATTERN = /(?<![A-Za-z0-9_$.])(?:window|globalThis|global|browser|self|root[A-Za-z0-9_$]*)\s*(?:\?\.|\.)\s*(?:window\s*(?:\?\.|\.)\s*)?(ChatUI[A-Za-z0-9_$]*)\b/g;

function skipTrivia(source, start) {
  let index = start;
  while (index < source.length) {
    if (/\s/.test(source[index])) {
      index += 1;
      continue;
    }
    if (source[index] === '/' && source[index + 1] === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
      continue;
    }
    if (source[index] === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      if (index < source.length) index += 2;
      continue;
    }
    break;
  }
  return index;
}

function readQuotedString(source, start) {
  const quote = source[start];
  if (quote !== '\'' && quote !== '"') return null;
  let index = start + 1;
  let value = '';
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      if (index + 1 >= source.length) return null;
      value += source[index + 1];
      index += 2;
      continue;
    }
    if (char === quote) return { value, end: index + 1 };
    if (char === '\n' || char === '\r') return null;
    value += char;
    index += 1;
  }
  return null;
}

function readRequireSpecifier(source, end) {
  let index = skipTrivia(source, end);
  if (source[index] !== '(') return null;
  index = skipTrivia(source, index + 1);
  const literal = readQuotedString(source, index);
  if (!literal) return null;
  index = skipTrivia(source, literal.end);
  if (source[index] !== ')') return null;
  return literal.value;
}

// Mask comments and literal contents so examples or UI text never look like
// dependencies; executable template expressions remain visible.
function scanJavaScriptSource(source) {
  const input = String(source || '');
  const masked = input.split('');
  const requires = [];
  const blank = index => {
    const char = input[index];
    masked[index] = char === '\n' || char === '\r' ? char : ' ';
  };
  let index = 0;
  let mode = 'code';
  let lastToken = 'start';
  const templateExpressionDepths = [];

  while (index < input.length) {
    const char = input[index];
    const next = input[index + 1];

    if (mode === 'template') {
      blank(index);
      if (char === '\\') {
        if (index + 1 < input.length) blank(index + 1);
        index += 2;
        continue;
      }
      if (char === '`') {
        mode = 'code';
        lastToken = 'value';
        index += 1;
        continue;
      }
      if (char === '$' && next === '{') {
        blank(index + 1);
        templateExpressionDepths.push(1);
        mode = 'code';
        lastToken = 'start';
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }

    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (char === '/' && next === '/') {
      blank(index);
      blank(index + 1);
      index += 2;
      while (index < input.length && input[index] !== '\n' && input[index] !== '\r') blank(index++);
      continue;
    }
    if (char === '/' && next === '*') {
      blank(index);
      blank(index + 1);
      index += 2;
      while (index < input.length && !(input[index] === '*' && input[index + 1] === '/')) blank(index++);
      if (index < input.length) {
        blank(index);
        blank(index + 1);
        index += 2;
      }
      continue;
    }
    if (char === '\'' || char === '"') {
      const quote = char;
      blank(index++);
      while (index < input.length) {
        const current = input[index];
        blank(index);
        if (current === '\\') {
          if (index + 1 < input.length) blank(++index);
          index += 1;
          continue;
        }
        if (current === quote) {
          index += 1;
          break;
        }
        if (current === '\n' || current === '\r') {
          index += 1;
          break;
        }
        index += 1;
      }
      lastToken = 'value';
      continue;
    }
    if (char === '`') {
      blank(index++);
      mode = 'template';
      continue;
    }
    // Heuristic regex detection prevents quotes inside regex literals from
    // opening string/comment state while preserving ordinary division.
    if (char === '/' && (lastToken === 'start' || lastToken === 'punct' || lastToken === 'keyword')) {
      blank(index++);
      let inCharacterClass = false;
      while (index < input.length) {
        const current = input[index];
        blank(index);
        if (current === '\\') {
          if (index + 1 < input.length) blank(++index);
          index += 1;
          continue;
        }
        if (current === '\n' || current === '\r') break;
        if (current === '[') inCharacterClass = true;
        else if (current === ']') inCharacterClass = false;
        else if (current === '/' && !inCharacterClass) {
          index += 1;
          break;
        }
        index += 1;
      }
      while (index < input.length && /[a-z]/i.test(input[index])) blank(index++);
      lastToken = 'value';
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index;
      while (end < input.length && /[A-Za-z0-9_$]/.test(input[end])) end += 1;
      const word = input.slice(index, end);
      for (let cursor = index; cursor < end; cursor += 1) masked[cursor] = input[cursor];
      if (word === 'require' && input[index - 1] !== '.') {
        const specifier = readRequireSpecifier(input, end);
        if (specifier && specifier.startsWith('.')) requires.push(specifier);
      }
      lastToken = REGEX_PREFIX_KEYWORDS.has(word) ? 'keyword' : 'value';
      index = end;
      continue;
    }
    if (/[0-9]/.test(char)) {
      let end = index + 1;
      while (end < input.length && /[0-9A-Za-z_.]/.test(input[end])) {
        masked[end] = input[end];
        end += 1;
      }
      lastToken = 'value';
      index = end;
      continue;
    }
    masked[index] = char;
    if (char === '{') {
      if (templateExpressionDepths.length) {
        templateExpressionDepths[templateExpressionDepths.length - 1] += 1;
      }
      lastToken = 'punct';
      index += 1;
      continue;
    }
    if (char === '}') {
      if (templateExpressionDepths.length) {
        const depth = templateExpressionDepths[templateExpressionDepths.length - 1];
        if (depth === 1) {
          templateExpressionDepths.pop();
          mode = 'template';
          index += 1;
          continue;
        }
        templateExpressionDepths[templateExpressionDepths.length - 1] -= 1;
      }
      lastToken = 'value';
      index += 1;
      continue;
    }
    if (char === '+' && next === '+') {
      masked[index + 1] = next;
      lastToken = 'value';
      index += 2;
      continue;
    }
    if (char === '-' && next === '-') {
      masked[index + 1] = next;
      lastToken = 'value';
      index += 2;
      continue;
    }
    lastToken = char === ')' || char === ']' ? 'value' : 'punct';
    index += 1;
  }

  const code = masked.join('');
  const globalAccesses = new Set();
  const globalDefinitions = new Set();
  for (const match of code.matchAll(GLOBAL_ACCESS_PATTERN)) {
    const name = match[1];
    globalAccesses.add(name);
    const tail = code.slice(match.index + match[0].length);
    if (/^\s*=(?!=|>)/.test(tail)) globalDefinitions.add(name);
  }

  return {
    requires: Array.from(new Set(requires)).sort(),
    globalAccesses: Array.from(globalAccesses).sort(),
    globalDefinitions: Array.from(globalDefinitions).sort(),
  };
}

function layerForPath(relativePathname) {
  const normalized = String(relativePathname || '').replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts[0] === 'client') return CLIENT_LAYER_SET.has(parts[1]) ? parts[1] : 'client';
  if (parts[0] === 'shared') return 'shared';
  if (parts[0] === 'server') return 'server';
  return null;
}

function isClientLayer(layer) {
  return layer === 'client' || CLIENT_LAYER_SET.has(layer);
}

function isForbiddenDependency(fromLayer, toLayer) {
  if (!fromLayer || !toLayer) return false;
  if (fromLayer === 'shared') return isClientLayer(toLayer) || toLayer === 'server';
  if (fromLayer === 'server') return isClientLayer(toLayer);
  if (!isClientLayer(fromLayer)) return false;
  if (toLayer === 'server') return true;
  if (fromLayer === 'features') return toLayer === 'app';
  if (fromLayer === 'ui') return toLayer === 'features' || toLayer === 'app';
  if (fromLayer === 'core') return ['services', 'ui', 'features', 'app'].includes(toLayer);
  if (fromLayer === 'services') return ['ui', 'features', 'app'].includes(toLayer);
  return false;
}

function collectForbiddenDependencies({ root, files, sources = null }) {
  const scannedFiles = [];
  const globalOwners = new Map();
  for (const filePath of files || []) {
    const relative = path.relative(root, filePath).replace(/\\/g, '/');
    const source = sources instanceof Map && sources.has(filePath)
      ? sources.get(filePath)
      : fs.readFileSync(filePath, 'utf8');
    const scan = scanJavaScriptSource(source);
    const layer = layerForPath(relative);
    scannedFiles.push({ filePath, relative, layer, scan });
    for (const name of scan.globalDefinitions) {
      if (!globalOwners.has(name)) globalOwners.set(name, []);
      globalOwners.get(name).push({ relative, layer });
    }
  }

  const edges = new Map();
  const addEdge = (relative, fromLayer, toLayer, reason) => {
    if (!isForbiddenDependency(fromLayer, toLayer)) return;
    if (!edges.has(relative)) edges.set(relative, new Map());
    const targets = edges.get(relative);
    if (!targets.has(toLayer)) targets.set(toLayer, new Set());
    targets.get(toLayer).add(reason);
  };

  for (const item of scannedFiles) {
    if (!item.layer) continue;
    for (const specifier of item.scan.requires) {
      const targetPath = path.resolve(path.dirname(item.filePath), specifier);
      const targetRelative = path.relative(root, targetPath).replace(/\\/g, '/');
      const targetLayer = layerForPath(targetRelative);
      addEdge(item.relative, item.layer, targetLayer, `require ${specifier}`);
    }
    const ownDefinitions = new Set(item.scan.globalDefinitions);
    for (const name of item.scan.globalAccesses) {
      if (ownDefinitions.has(name)) continue;
      for (const owner of globalOwners.get(name) || []) {
        addEdge(item.relative, item.layer, owner.layer, `global ${name}`);
      }
    }
  }

  const nodes = Array.from(edges, ([file, targets]) => ({
    file,
    fromLayer: layerForPath(file),
    targets: Array.from(targets, ([toLayer, reasons]) => ({
      toLayer,
      reasons: Array.from(reasons).sort(),
    })).sort((left, right) => left.toLayer.localeCompare(right.toLayer)),
  })).sort((left, right) => left.file.localeCompare(right.file));
  const count = nodes.reduce((sum, node) => sum + node.targets.length, 0);
  return { count, nodes };
}

module.exports = {
  CLIENT_LAYERS,
  GLOBAL_ACCESS_PATTERN,
  scanJavaScriptSource,
  layerForPath,
  isForbiddenDependency,
  collectForbiddenDependencies,
};

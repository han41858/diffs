import 'monaco-editor/esm/vs/basic-languages/css/css.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/html/html.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/rust/rust.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/shell/shell.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/xml/xml.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution.js';
import { jsonDefaults } from 'monaco-editor/esm/vs/language/json/monaco.contribution.js';

// Use the built-in JSON tokenizer without enabling worker-backed providers.
jsonDefaults.setModeConfiguration({ tokens: true });

const names = new Map([
  ['dockerfile', 'dockerfile'],
  ['.bashrc', 'shell'],
  ['.zshrc', 'shell'],
]);

const extensions = new Map([
  ['ts', 'typescript'],
  ['tsx', 'typescript'],
  ['mts', 'typescript'],
  ['cts', 'typescript'],
  ['js', 'javascript'],
  ['jsx', 'javascript'],
  ['mjs', 'javascript'],
  ['cjs', 'javascript'],
  ['json', 'json'],
  ['jsonc', 'json'],
  ['html', 'html'],
  ['htm', 'html'],
  ['css', 'css'],
  ['md', 'markdown'],
  ['markdown', 'markdown'],
  ['xml', 'xml'],
  ['svg', 'xml'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
  ['py', 'python'],
  ['rs', 'rust'],
  ['sh', 'shell'],
  ['bash', 'shell'],
  ['zsh', 'shell'],
  ['dockerfile', 'dockerfile'],
]);

function fileExtension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
}

export function textLanguage(fileName: string) {
  const name = fileName.toLowerCase();
  return names.get(name) ?? extensions.get(fileExtension(name)) ?? 'plaintext';
}

export function structureFormat(fileName: string) {
  const language = textLanguage(fileName);
  if (language === 'xml') return language;
  if (language === 'json')
    return textComparisonRule(fileName) ? 'jsonc' : language;
}

export function tableFormat(fileName: string) {
  const extension = fileExtension(fileName.toLowerCase());
  if (extension === 'csv' || extension === 'tsv') return extension;
}

export type CommentRange = [start: number, end: number];
export type CommentScannerFactory = () => (line: string) => CommentRange[];

export function textComparisonRule(fileName: string) {
  return fileExtension(fileName.toLowerCase()) === 'jsonc'
    ? createJsoncCommentScanner
    : undefined;
}

function createJsoncCommentScanner() {
  let inString = false;
  let inBlock = false;

  return (line: string): CommentRange[] => {
    const ranges: CommentRange[] = [];
    for (let i = 0; i < line.length || (i === 0 && inBlock);) {
      if (inBlock || (!inString && line.startsWith('/*', i))) {
        const close = line.indexOf('*/', inBlock ? i : i + 2);
        inBlock = close === -1;
        const end = inBlock ? line.length : close + 2;
        ranges.push([i, end]);
        if (inBlock) break;
        i = end;
      } else if (!inString && line.startsWith('//', i)) {
        ranges.push([i, line.length]);
        break;
      } else if (inString && line[i] === '\\') {
        i += 2;
      } else {
        if (line[i] === '"') inString = !inString;
        i++;
      }
    }
    return ranges;
  };
}

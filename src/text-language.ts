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

export function textLanguage(fileName: string) {
  const name = fileName.toLowerCase();
  const dot = name.lastIndexOf('.');
  return (
    names.get(name) ??
    (dot > 0 ? extensions.get(name.slice(dot + 1)) : undefined) ??
    'plaintext'
  );
}

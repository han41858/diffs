declare module 'monaco-editor/esm/vs/editor/contrib/find/browser/findController.js' {
  import type { editor } from 'monaco-editor/esm/vs/editor/editor.api.js';

  interface FindState {
    readonly isRevealed: boolean;
    onFindReplaceStateChange(
      listener: (event: { isRevealed: boolean }) => void,
    ): { dispose(): void };
    change(
      value: {
        isRevealed?: boolean;
        isReplaceRevealed?: boolean;
        searchString?: string;
        replaceString?: string;
        searchScope?: null;
      },
      moveCursor: boolean,
    ): void;
  }

  export const CommonFindController: {
    get(pane: editor.IStandaloneCodeEditor): { getState(): FindState } | null;
  };
}

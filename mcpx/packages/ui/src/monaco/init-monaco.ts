import { loader as monacoLoader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import EditorWorker from "../monaco/editor.worker.js?worker";
import JsonWorker from "../monaco/json.worker.js?worker";

export const initMonaco = () => {
  // Set up workers first
  window.MonacoEnvironment = {
    getWorker(_, label) {
      switch (label) {
        case "editorWorkerService":
          return new EditorWorker();
        case "json":
          return new JsonWorker();
        default:
          throw new Error(`Unknown label ${label}`);
      }
    },
  };

  monacoLoader.config({ monaco });
  monacoLoader.init();
};

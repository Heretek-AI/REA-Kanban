import { cpp } from "@codemirror/lang-cpp";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useEffect, useRef } from "react";

interface CodePaneProps {
  value: string;
  language?: "cpp" | "plain";
  height?: number;
}

/** Read-only CodeMirror pane (D21: disassembly / decompiled C). */
export function CodePane({
  value,
  language = "cpp",
  height = 220,
}: CodePaneProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const parent = ref.current;
    if (parent === null) return undefined;
    const extensions = [
      EditorView.editable.of(false),
      EditorView.lineWrapping,
      ...(language === "cpp" ? [cpp()] : []),
    ];
    const state = EditorState.create({ doc: value, extensions });
    const view = new EditorView({ state, parent });
    return () => view.destroy();
  }, [value, language]);

  return (
    <div
      ref={ref}
      className="overflow-auto rounded border border-zinc-800 bg-zinc-950 font-mono text-xs"
      style={{ maxHeight: height }}
    />
  );
}

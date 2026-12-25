import { Accessor, createEffect, on, onCleanup, onMount } from "solid-js";

import { defaultKeymap, history } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { Compartment, EditorState, Text } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { css } from "styled-system/css";

import { scrollableStyles } from "../../../directives/scrollable";
import { AutoCompleteSearchSpace } from "../../utils/autoComplete";

import { useDevice } from "@revolt/common";
import { codeMirrorAutoComplete } from "./codeMirrorAutoComplete";
import { isInFencedCodeBlock } from "./codeMirrorCommon";
import { codeMirrorEmoticons } from "./codeMirrorEmoticons";
import { smartLineWrapping } from "./codeMirrorLineWrap";
import { markPlugins } from "./codeMirrorMarks";
import { markdownTheme } from "./codeMirrorTheme";
import { codeMirrorWidgets } from "./codeMirrorWidgets";

interface Props {
  /**
   * Auto focus the input on creation
   */
  autoFocus?: boolean;

  /**
   * Placeholder to show when no text is shown
   */
  placeholder?: string;

  /**
   * Initial value to show in the text box
   */
  initialValue?: readonly [string];

  /**
   * Text to start with when the editor is created, if it differs from
   * `initialValue`. Read once: later changes to it are ignored.
   */
  createdWith?: string;

  /**
   * Signal for sending a node replacement or focus request to the editor.
   * Text also focuses the editor, unless it is marked "unfocused".
   */
  nodeReplacement?: readonly [string | "_focus", "unfocused"?];

  /**
   * Event is fired when the text content changes
   * @param value Text value
   */
  onChange: (value: string) => void;

  /**
   * Event is fired when user submits (Enter) content
   */
  onComplete?: () => void;

  /**
   * Event is fired when any keys are input
   */
  onTyping?: () => void;

  /**
   * Event is fired when 'previous context' is requested
   * i.e. edit the last message (given current is empty)
   */
  onPreviousContext?: () => void;

  /**
   * Auto complete search space
   */
  autoCompleteSearchSpace?: Accessor<AutoCompleteSearchSpace>;
}

const placeholderCompartment = new Compartment();

// Chrome on Android drives CodeMirror through the EditContext API by default.
// Gesture ("swipe"/glide) typing does not survive that path: Gboard and
// SwiftKey commit a swiped word as one composition update, EditContext reports
// it back inconsistently, and the word is dropped — sometimes wedging the
// editor read-only until it's re-focused. Opting back into the contenteditable
// input path restores gesture typing, autocorrect and word suggestions;
// CodeMirror has handled Android whole-word replacement there for years.
//
// No effect anywhere else: CodeMirror only reaches for EditContext on Android.
(EditorView as unknown as { EDIT_CONTEXT: boolean }).EDIT_CONTEXT = false;

/**
 * Text editor powered by CodeMirror
 */
export function TextEditor2(props: Props) {
  const editorScrollbarClasses = scrollableStyles();

  const { isMobile } = useDevice();
  const codeMirror = document.createElement("div");
  codeMirror.className = editor;

  //Custom CSS
  codeMirror.style.minWidth = "0";

  /**
   * Handle 'Enter' key presses
   * Submit only if not currently in a code block
   */
  const enterKeymap = keymap.of([
    {
      key: isMobile ? "Ctrl-Enter" : "Enter",
      //TODO Ctrl-Enter is only detected on Firefox mobile, not Chrome mobile
      run: (view) => {
        if (!props.onComplete) return false;

        const cursor = view.state.selection.main;
        if (!isInFencedCodeBlock(view.state, cursor.from, cursor.to)) {
          props.onComplete();
          return true;
        } else {
          return false;
        }
      },
    },
  ]);

  /**
   * Handle 'ArrowUp' key presses
   */
  const arrowUpKeymap = keymap.of([
    {
      key: "ArrowUp",
      run: (view) => {
        if (view.state.doc.length > 0 || !props.onPreviousContext) return false;
        props.onPreviousContext();
        return true;
      },
    },
  ]);

  // A draft carried over continues at its end, as it would have in the
  // editor this one replaces
  // eslint-disable-next-line solid/reactivity
  const carried = props.createdWith;
  const carriedDoc =
    carried === undefined ? undefined : Text.of(carried.split(/\r\n?|\n/));

  /**
   * CodeMirror instance
   */
  const view = new EditorView({
    parent: codeMirror,
    state: EditorState.create({
      doc: carriedDoc ?? props.initialValue?.[0],
      selection: carriedDoc ? { anchor: carriedDoc.length } : undefined,
      extensions: [
        /* Enable browser spellchecking, autocorrect and word suggestions.
           `autocorrect` and `autocapitalize` are enumerated attributes, so
           they need real keywords — "true" is not one of them, and mobile
           keyboards read these to decide whether to offer suggestions and
           gesture typing at all. */
        EditorView.contentAttributes.of({
          spellcheck: "true",
          autocorrect: "on",
          autocapitalize: "sentences",
        }),

        /* Mount keymaps */
        enterKeymap,
        arrowUpKeymap,
        keymap.of(defaultKeymap as never), // required for atomic ranges to work: https://github.com/codemirror/dev/issues/923

        /* Enable history */
        history(),

        /* Use the bundled Markdown syntax */
        markdown({ base: markdownLanguage }),

        /* Linewrapping */
        smartLineWrapping,

        /* Placeholder */
        placeholderCompartment.of(
          // eslint-disable-next-line solid/reactivity
          props.placeholder ? placeholder(props.placeholder) : [],
        ),

        /* Autocomplete */
        // eslint-disable-next-line solid/reactivity
        codeMirrorAutoComplete(props.autoCompleteSearchSpace),

        /* Expand ":D" and friends into emoji */
        codeMirrorEmoticons(),

        /* Custom items */
        codeMirrorWidgets(),
        markPlugins,

        /* Widgets */
        markdownTheme,

        /* Handle change event */
        // eslint-disable-next-line solid/reactivity
        EditorView.updateListener.of((view) => {
          if (view.docChanged) {
            const text = view.state.doc.toString().trim();
            props.onChange?.(text);
            if (text) props.onTyping?.();
          }
        }),
      ],
    }),
  });

  // Apply shared scrollbar styles from the exported scrollable style classes.
  const scroller = codeMirror.querySelector<HTMLDivElement>(".cm-scroller");
  if (scroller) {
    scroller.classList.add(...editorScrollbarClasses.split(" "));
  }

  // connect signals to extensions
  createEffect(
    on(
      () => props.placeholder,
      (text) => {
        view.dispatch({
          effects: placeholderCompartment.reconfigure(
            text ? placeholder(text) : [],
          ),
        });
      },
      {
        defer: true,
      },
    ),
  );

  // set initial value
  createEffect(
    on(
      () => props.initialValue?.[0] ?? "",
      (text) => {
        // A keyboard still composing a word keeps its own copy of the text
        // it is replacing, and commits that copy back after the change (on
        // Android, the message just sent reappeared in the composer). Taking
        // focus away ends the composition first; focusing again starts the
        // keyboard over on the new text.
        const restartKeyboard = view.compositionStarted && view.hasFocus;
        if (restartKeyboard) view.contentDOM.blur();

        view.dispatch(
          view.state.update({
            changes: { from: 0, to: view.state.doc.length, insert: text },
            selection: {
              anchor: text.length,
            },
          }),
        );

        if (restartKeyboard) view.focus();
      },
      {
        defer: true,
      },
    ),
  );

  // apply changes
  createEffect(
    on(
      () => props.nodeReplacement,
      (value) => {
        if (value) {
          if (value[1] !== "unfocused") view.focus();

          const text = value[0];
          if (text !== "_focus") {
            view.dispatch(view.state.replaceSelection(text));
            if (text) props.onTyping?.();
            props.onChange(view.state.doc.toString());
          }
        }
      },
      {
        defer: true,
      },
    ),
  );

  // CodeMirror resolves its root from the parent at construction, and the
  // parent is still detached there, so it falls back to the main `document`.
  // The root decides where selection is read, where the `selectionchange`
  // listener sits and where the base theme styles are injected, so an editor
  // rendered into a chat window (another document) must be re-pointed once
  // attached. In the main window this is a no-op.
  let rootMoved = false;
  const syncRoot = () => {
    if (!codeMirror.isConnected) return;
    const doc = codeMirror.ownerDocument;
    if (view.root === doc) return;

    view.setRoot(doc);
    view.requestMeasure();
    // the first measure ran against the main window, before the chat
    // window's own fonts had loaded
    doc.fonts?.ready.then(() => view.requestMeasure());
    rootMoved = true;
  };

  onMount(syncRoot);

  // fallback for an ancestor that attaches after mount
  codeMirror.addEventListener("focusin", syncRoot);

  // the window listeners now live on the chat window: release them when the
  // composer unmounts (channel switch) rather than piling up on that window
  onCleanup(() => rootMoved && view.destroy());

  // auto focus on mount
  onMount(
    () =>
      props.autoFocus &&
      // owner window's timer: the main window's may be throttled while it is
      // hidden behind a chat window
      (codeMirror.ownerDocument.defaultView ?? window).setTimeout(() => {
        view.focus();

        view.dispatch(
          view.state.update({
            selection: {
              anchor: view.state.doc.length,
            },
          }),
        );
      }, 0),
  );

  return <>{codeMirror}</>;
}

const editor = css({
  display: "inline-flex",
  height: "100%",
  width: "100%",
  flexGrow: 1,
  alignSelf: "center",

  color: "var(--md-sys-color-on-surface)",

  fontWeight: 400,
  fontSize: "var(--message-size)",
  fontFamily: "var(--fonts-primary)",

  "& .cm-editor": {
    width: "100%",
    alignSelf: "center",
    maxHeight: "100%",
  },

  "& .cm-editor.cm-focused": {
    outline: "none !important",
  },

  // copied from elements.ts
  "& .md-h1": {
    fontSize: "2em",
    fontWeight: 600,
  },
  "& .md-h2": {
    fontSize: "1.6em",
    fontWeight: 600,
  },
  "& .md-h3": {
    fontSize: "1.4em",
    fontWeight: 600,
  },
  "& .md-h4": {
    fontSize: "1.2em",
    fontWeight: 600,
  },
  "& .md-h5": {
    fontSize: "1em",
    fontWeight: 600,
  },
  "& .md-h6": {
    fontSize: "0.8em",
    fontWeight: 600,
  },

  "& .md-meta-atom": {
    fontSize: "inherit",
    fontWeight: "inherit",
  },

  "& .md-meta.md-list": {
    fontFamily: "var(--fonts-monospace)",
    fontWeight: "bold",
    opacity: "0.5",
  },

  "& .md-emph": {
    fontStyle: "italic",
  },

  "& .md-bold": {
    fontWeight: "bold",
  },

  "& .md-link": {
    textDecoration: "underline",
  },

  "& .md-strikethrough": {
    textDecoration: "line-through",
    textDecorationColor: "color-mix(in srgb, currentColor 40%, transparent)",
    textDecorationThickness: "2px",
  },

  "& .md-hr": {
    fontWeight: "bold",
  },

  "& .md-code": {
    fontFamily: "var(--fonts-monospace)",

    padding: "0.5px 4px",

    color: "#c9d1d9",
    background: "#0d1117",
  },

  // adapted from elements.ts
  "& .md-quote.md-meta": {
    fontWeight: "bold",
  },

  "& .md-quote": {
    '&, &[class*="md-quote md-quote md-quote"]': {
      color: "var(--md-sys-color-on-secondary-container)",
      background: "var(--md-sys-color-secondary-container)",
      "--border": "var(--md-sys-color-secondary)",
    },

    '&[class="md-quote md-quote"], &[class="md-quote md-quote md-meta"], &[class="md-quote md-quote md-text"], &[class*="md-quote md-quote md-quote md-quote"]':
      {
        color: "var(--md-sys-color-on-tertiary-container)",
        background: "var(--md-sys-color-tertiary-container)",
        "--border": "var(--md-sys-color-tertiary)",
      },
  },

  // "& .md-comment": {},
});

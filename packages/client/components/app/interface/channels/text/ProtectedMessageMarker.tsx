import { Show, createMemo } from "solid-js";

import { styled } from "styled-system/jsx";

import {
  markerCopy,
  messageCopy,
  shieldLabel,
} from "@revolt/client/protectedCopy";
import type {
  ProtectedMarkerKind,
  ProtectedMessageView,
} from "@revolt/client/protectedTextTypes";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

/**
 * Protected channel message marker (W4 plan D22 / 4.4, design 9.2 / 9.3,
 * lane C10).
 *
 * Renders IN PLACE of a message body for a `ProtectedMessageView` that is
 * not `ok`, so a marker is never mistaken for a normal message: it always
 * carries a glyph and italic copy, and red markers sit in an outlined,
 * alert-tinted box. Red markers are loud; gray markers (the message predates
 * this device, used a key it never had, or was sent after this device was
 * removed) are expected and muted.
 *
 * Besides the marker kinds it takes:
 * - `pending`: the view is `{status: "pending"}` (in place of the body).
 * - `not_available`: a protected channel row on a device without the
 *   protected bridge (web, Electron, Android, iOS, unprovisioned Tauri), in
 *   place of the body; otherwise the row would sit on `pending` forever.
 * - `ts_skew` / `sender_not_verified`: informational notes for an `ok`
 *   view's `tsSkew` / `!senderVerified`, rendered UNDER the decrypted body.
 * - `files_unsupported` (S2, OR-20): informational note for an `ok` view
 *   with files, via `ProtectedFilesNote` (never the count, names or any file
 *   field). S3: only where `ProtectedAttachments` can't list them (a shell
 *   without the file plane, or files this build can't open).
 *
 * `unsupported_version` (S2, OR-19: a newer envelope version) is a gray
 * marker: this build is outdated, nothing is under attack.
 *
 * `removed_self` (S4, design 9.2: sent after this device was removed) is a
 * gray marker too: being unable to read it is what removal means.
 *
 * Only C0 copy is rendered: never plaintext, ids or server content. Imports
 * are file paths (never a barrel) and the only `styled` call uses a string
 * tag; styling over an imported component at module scope blanks the app
 * at boot.
 */

/** Informational notes for an `ok` view (design 9.2 `ts_skew`). */
export type ProtectedMessageNoteKind =
  | "ts_skew"
  | "sender_not_verified"
  | "files_unsupported";

/** The `ok` arm of the decrypted view. */
type ProtectedOkView = Extract<ProtectedMessageView, { status: "ok" }>;

/** Everything this component renders. */
export type ProtectedMessageMarkerKind =
  | ProtectedMarkerKind
  | "pending"
  | "not_available"
  | ProtectedMessageNoteKind;

/** red = loud alarm; gray / info = not an alarm; pending = decrypting. */
export type ProtectedMarkerTone = "red" | "gray" | "info" | "pending";

/**
 * Tone for each kind (design 9.2 marker column). An unknown kind at runtime
 * falls through to red: fail closed, loud.
 */
export function markerTone(
  kind: ProtectedMessageMarkerKind,
): ProtectedMarkerTone {
  switch (kind) {
    case "decrypt_failed":
    case "unverified_sender":
    case "removed_sender":
    case "replay":
    case "malformed":
    case "unencrypted_row":
    case "error":
      return "red";
    // `unsupported_version` (S2, OR-19): a newer envelope version, so this
    // build is outdated; nothing is under attack.
    // `removed_self` (S4): sent after this device was removed, so it has no
    // key for it; expected, same tone as `sent_before_join`.
    case "sent_before_join":
    case "removed_self":
    case "unknown_key":
    case "unsupported_version":
      return "gray";
    case "not_available":
      return "gray";
    case "ts_skew":
    case "sender_not_verified":
    case "files_unsupported":
      return "info";
    case "pending":
      return "pending";
    default: {
      const _exhaustive: never = kind;
      return "red";
    }
  }
}

/** C0 copy for each kind; marker kinds go through `markerCopy`. */
function markerText(kind: ProtectedMessageMarkerKind): string {
  switch (kind) {
    case "pending":
      return messageCopy.pending();
    case "not_available":
      // C0's short state label; the full notice sentence would repeat on
      // every row of the history.
      return shieldLabel("not_available");
    case "ts_skew":
      return messageCopy.tsSkew();
    case "sender_not_verified":
      return messageCopy.senderNotVerified();
    case "files_unsupported":
      return messageCopy.filesUnsupported();
    case "removed_self":
      // S4: its own line, never the "before this device joined" one.
      return markerCopy("removed_self");
    default:
      // `markerCopy` is exhaustive and falls back to the catch-all copy.
      return markerCopy(kind);
  }
}

/** One Material symbol per tone (a missing tone fails tsc). */
const TONE_GLYPH: Record<ProtectedMarkerTone, string> = {
  red: "gpp_bad",
  gray: "key_off",
  info: "info",
  pending: "hourglass_top",
};

/** The tone's glyph; `not_available` shows the slashed shield instead. */
function markerGlyph(
  kind: ProtectedMessageMarkerKind,
  tone: ProtectedMarkerTone,
): string {
  return kind === "not_available" ? "remove_moderator" : TONE_GLYPH[tone];
}

interface Props {
  kind: ProtectedMessageMarkerKind;
}

export function ProtectedMessageMarker(props: Props) {
  const tone = createMemo(() => markerTone(props.kind));
  const text = createMemo(() => markerText(props.kind));

  return (
    <Marker
      tone={tone()}
      role="note"
      aria-label={text()}
      data-protected-marker={props.kind}
    >
      <Symbol size={tone() === "info" ? 14 : 16} data-marker-glyph>
        {markerGlyph(props.kind, tone())}
      </Symbol>
      <span>{text()}</span>
    </Marker>
  );
}

/**
 * S2 (OR-20): the files note shows only for a real count above 0 (v1 rows
 * and v2 rows without files carry 0). S3: or for a view that carries files,
 * whatever its count says, so files that can't be listed are never silent.
 * Only that there are some is read; nothing about the files reaches the UI.
 */
export function filesNoteShown(
  view: Pick<ProtectedOkView, "filesUnsupported" | "files">,
): boolean {
  const n: unknown = view.filesUnsupported;
  const files: unknown = view.files;
  return (
    (typeof n === "number" && n > 0) ||
    (Array.isArray(files) && files.length > 0)
  );
}

/** The files note for an `ok` view, rendered UNDER the decrypted body. */
export function ProtectedFilesNote(props: { view: ProtectedOkView }) {
  return (
    <Show when={filesNoteShown(props.view)}>
      <ProtectedMessageMarker kind="files_unsupported" />
    </Show>
  );
}

const Marker = styled("div", {
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    width: "fit-content",
    maxWidth: "100%",
    fontStyle: "italic",
    overflowWrap: "anywhere",
  },
  variants: {
    tone: {
      red: {
        marginBlock: "var(--gap-xs)",
        padding: "var(--gap-sm) var(--gap-md)",
        borderRadius: "var(--borderRadius-md)",
        border:
          "1px solid var(--sloga-protected-alert, var(--md-sys-color-error))",
        background:
          "color-mix(in srgb, var(--sloga-protected-alert, var(--md-sys-color-error)) 14%, transparent)",
        color: "var(--md-sys-color-on-surface)",
        fontWeight: 500,

        "& [data-marker-glyph]": {
          color: "var(--sloga-protected-alert, var(--md-sys-color-error))",
        },
      },
      gray: {
        color: "var(--md-sys-color-outline)",
      },
      info: {
        marginTop: "var(--gap-xs)",
        color: "var(--md-sys-color-outline)",
        fontSize: "0.75rem",
      },
      pending: {
        color: "var(--md-sys-color-outline)",
      },
    },
  },
});

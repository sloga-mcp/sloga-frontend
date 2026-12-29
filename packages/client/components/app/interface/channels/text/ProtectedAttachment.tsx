import {
  type JSX,
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  untrack,
} from "solid-js";

import { Capacitor } from "@capacitor/core";
import { useLingui } from "@lingui-solid/solid/macro";
import { Message } from "stoat.js";
import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { type E2EEBridge, useClient } from "@revolt/client";
import { protectedFileState } from "@revolt/client/protectedAttachmentPolicy";
import { fileStateCopy, noticeCopy } from "@revolt/client/protectedCopy";
import {
  type ProtectedNoticeKind,
  protectedNoticeForError,
} from "@revolt/client/protectedShield";
import { protectedFileStates } from "@revolt/client/protectedTextMessages";
import type {
  FileMeta,
  ProtectedMessageView,
} from "@revolt/client/protectedTextTypes";
import { useProtectedShield } from "@revolt/client/useProtectedChannel";
import { E2EE_STREAMED_CEILING, isChunkedSize } from "@revolt/common/lib/env";
import { useModals } from "@revolt/modal";
import { MediaSaveButton } from "@revolt/ui/components/features/messaging/elements/MediaSaveButton";
import { Symbol } from "@revolt/ui/components/utils/Symbol";
import { humanFileSize } from "@revolt/ui/components/utils/files/humanFileSize";

// Relative, not the `@revolt/app` barrel (see EncryptedAttachment.tsx).
import { MessageContextMenu } from "../../../menus/MessageContextMenu";
import { ChunkedFileCard } from "./ChunkedFileCard";
import { useMessage } from "./Message";
import {
  type FileHold,
  type FileTone,
  afterFetch,
  autoFetchWanted,
  chunkedActive,
  chunkedShow,
  fetchHeldMs,
  fetchIsRetry,
  fetchOffered,
  fileAttemptKey,
  fileAttemptsOf,
  fileHold,
  fileTone,
  nextWakeMs,
  protectedFetchAllowed,
  protectedFileName,
  protectedFileRows,
  protectedFilesMode,
  protectedPreviewKind,
  recheckAfter,
  refusalTone,
  saveOffered,
  shownRefusal,
  shownState,
} from "./protectedAttachmentView";

/**
 * The files of one Protected channel message (S3 lane F1i, design 9.2).
 *
 * Fed from the decrypted view only: never the row's server fields, so an
 * Autumn file of a row from before the channel was protected can't get here.
 * Bytes never reach this realm: native fetches, verifies and decrypts; a
 * ready file renders from the shell's channel URL and is saved by the
 * shell's own dialog. No copy-image. Fetches are lazy: a file is downloaded
 * once it is on screen, and after a refusal only when asked. None is started
 * while the bridge says the channel may not fetch, pressed or not: an access
 * miss answers like a missing file and uses up the file's fetches of the day.
 * A file above the chunked floor is the chunked card instead: downloaded in
 * parts by native only when asked, saved by the shell, never previewed.
 *
 * A file that can't be shown says so in grey or in a plain card, never with
 * the red message marker. Where the files can't be listed (a shell without
 * the file plane, files this build can't open) `fallback` shows instead.
 */
export function ProtectedAttachments(props: {
  view: Extract<ProtectedMessageView, { status: "ok" }>;
  channelId: string;
  messageId: string;
  message?: Message;
  e2ee: E2EEBridge | undefined;
  fallback: JSX.Element;
}) {
  /** The shell's answer; null until it is known. */
  const [available, setAvailable] = createSignal<boolean | null>(null);

  const rows = createMemo(() => protectedFileRows(props.view.files));
  /** Keyed by the file's own index: a new view keeps the mounted files. */
  const indexes = createMemo(() => rows().map((f) => f.idx));

  createEffect(() => {
    if (rows().length === 0) return;
    const bridge = props.e2ee;
    // A tracked read: asked again when this window becomes capable.
    if (!bridge || !bridge.protectedTextCapable()) {
      setAvailable(false);
      return;
    }
    let live = true;
    onCleanup(() => (live = false));
    bridge.protectedAttachmentsAvailable().then(
      (ok) => live && setAvailable(ok === true),
      () => live && setAvailable(false),
    );
  });

  return (
    <Show
      when={protectedFilesMode(props.view, available()) === "files"}
      fallback={props.fallback}
    >
      <FileList channelId={props.channelId} e2ee={props.e2ee}>
        {(channel) => (
          <For each={indexes()}>
            {(idx) => (
              <Show when={rows().find((f) => f.idx === idx)}>
                {(meta) => (
                  <ProtectedAttachment
                    meta={meta()}
                    channelId={props.channelId}
                    messageId={props.messageId}
                    message={props.message}
                    e2ee={props.e2ee}
                    available={available()}
                    allowed={channel.allowed()}
                    hold={channel.hold()}
                  />
                )}
              </Show>
            )}
          </For>
        )}
      </FileList>
    </Show>
  );
}

/** The list, with one reading of the channel for all its files. */
function FileList(props: {
  channelId: string;
  e2ee: E2EEBridge | undefined;
  children: (channel: {
    allowed: () => boolean;
    hold: () => FileHold | null;
  }) => JSX.Element;
}) {
  const shield = useProtectedShield(() => props.channelId);
  const allowed = createMemo(() =>
    protectedFetchAllowed(props.e2ee, props.channelId),
  );
  const hold = createMemo(() =>
    fileHold({ allowed: allowed(), shield: shield() }),
  );
  return <div class={list}>{props.children({ allowed, hold })}</div>;
}

/** One file. */
function ProtectedAttachment(props: {
  meta: FileMeta;
  channelId: string;
  messageId: string;
  message?: Message;
  e2ee: E2EEBridge | undefined;
  available: boolean | null;
  /** `protectedFetchAllowed` for the channel. */
  allowed: boolean;
  /** Why nothing may be downloaded in the channel, when nothing may. */
  hold: FileHold | null;
}) {
  const { t } = useLingui();
  const { openModal, showError } = useModals();
  const client = useClient();
  const { reactPicker } = useMessage();

  const [host, setHost] = createSignal<HTMLDivElement>();
  const [visible, setVisible] = createSignal(false);
  /** Read by what depends on the time; set when that changes. */
  const [now, setNow] = createSignal(Date.now(), { equals: false });
  /** The user pressed for a download here, so its state lines are read out. */
  const [asked, setAsked] = createSignal(false);
  /** The preview failed to load (a chat window, or the bytes are gone). */
  const [broken, setBroken] = createSignal(false);
  /** A file of this message changed in the file state store. */
  const [changed, setChanged] = createSignal(0, { equals: false });
  let saving = false;
  let rechecked = false;
  /** Aborted when this row leaves or shows another file. */
  let leaving = new AbortController();

  createEffect(() =>
    onCleanup(
      protectedFileStates.subscribe(props.channelId, props.messageId, () =>
        setChanged(0),
      ),
    ),
  );

  /** A notice's words here: all channels of a Protected server share storage. */
  const fileNotice = (kind: ProtectedNoticeKind, max: number | null) =>
    noticeCopy(kind, max, null, null, {
      sharedPool: client().isInPinnedServer(props.channelId),
    });

  const attempts = () => fileAttemptsOf(props.e2ee);
  const key = createMemo(() =>
    fileAttemptKey(props.channelId, props.messageId, props.meta.idx),
  );
  /** This session's attempts, which outlive the row. */
  const [attempted, setAttempted] = createSignal(0, { equals: false });
  createEffect(() =>
    onCleanup(
      attempts().subscribe(key(), () => {
        setNow(Date.now());
        setAttempted(0);
      }),
    ),
  );
  const attempt = createMemo(() => {
    attempted();
    return attempts().get(key());
  });

  createEffect(() => {
    key();
    const mine = new AbortController();
    leaving = mine;
    onCleanup(() => mine.abort());
  });

  /** The file as it stands: the store's verdict, else the view's. */
  const file = createMemo(() => {
    changed();
    return (
      protectedFileStates.get(
        props.channelId,
        props.messageId,
        props.meta.idx,
      ) ?? props.meta
    );
  });

  /** Android and iOS: no native save dialog, so no Save. */
  const mobileShell = Capacitor.isNativePlatform();

  /**
   * Above the chunked floor, by size alone: never fetched whole, previewed
   * or exported here, only through the chunked card.
   */
  const chunked = createMemo(() => isChunkedSize(props.meta.size));

  const state = createMemo(() =>
    shownState({
      file: file(),
      attempt: attempt(),
      mobileShell,
      hold: props.hold,
      now: now(),
      chunked: chunked(),
    }),
  );

  const target = createMemo(() => ({
    kind: "channel" as const,
    channelId: props.channelId,
    messageId: props.messageId,
    idx: props.meta.idx,
  }));
  /** The chunked card's download or save waits or runs. */
  const active = createMemo(
    () => chunked() && chunkedActive(props.e2ee?.chunkedView(target()).status),
  );
  /** The chunked card and the bridge it needs; undefined for the row. */
  const card = createMemo(() => {
    const bridge = props.e2ee;
    const how = chunkedShow({
      chunked: chunked(),
      overCeiling: !(props.meta.size <= E2EE_STREAMED_CEILING),
      file: file(),
      available: props.available,
      hold: props.hold,
      active: active(),
    });
    return bridge && (how === "card" || how === "arrived_too_early")
      ? { bridge, arrivedTooEarly: how === "arrived_too_early" }
      : undefined;
  });
  const refusal = createMemo(() => shownRefusal(state(), attempt().work));
  /** What is left of a 429's wait; 0 without one. */
  const heldMs = createMemo(() => fetchHeldMs(refusal(), now()));
  const held = () => heldMs() > 0;
  const name = () => protectedFileName(props.meta.name);
  const humanSize = () => humanFileSize(props.meta.size);

  const url = createMemo(() =>
    state() === "ready" && props.available === true && !chunked()
      ? props.e2ee?.protectedAttachmentUrl(
          props.channelId,
          props.messageId,
          props.meta.idx,
        )
      : undefined,
  );

  /** What previews, and from where; nothing once loading it failed. */
  const preview = createMemo(() => {
    const src = url();
    const kind = protectedPreviewKind(props.meta.mime);
    return src !== undefined && kind !== null && !broken()
      ? { src, kind }
      : undefined;
  });
  const previewOf = (kind: "image" | "video" | "audio") =>
    preview()?.kind === kind ? preview()!.src : undefined;

  const canSave = () =>
    !chunked() &&
    saveOffered({
      state: state(),
      available: props.available,
      mobileShell,
    });

  const canFetch = () =>
    !chunked() &&
    fetchOffered({
      state: state(),
      available: props.available,
      allowed: props.allowed,
      refusal: refusal(),
      attempt: attempt(),
      now: now(),
    });
  const retries = () => fetchIsRetry(refusal(), attempt());

  const recheck = () =>
    protectedFileStates.recheck(props.channelId, props.messageId);

  async function download(pressed: boolean) {
    const bridge = props.e2ee;
    if (!bridge || chunked() || held() || !canFetch()) return;
    const channelId = props.channelId;
    // Not only the memo: asked again at the moment of the fetch.
    if (!protectedFetchAllowed(bridge, channelId)) return;
    const messageId = props.messageId;
    const meta = props.meta;
    const tries = attempts();
    const id = key();
    const { signal } = leaving;
    const unavailable = protectedFileState(file()) === "unavailable";
    if (pressed) setAsked(true);
    tries.started(id, pressed);
    try {
      const got = await bridge.fetchProtectedAttachment(
        channelId,
        messageId,
        meta.idx,
        { signal },
      );
      const after = afterFetch(meta, got);
      setBroken(false);
      if (after.file) {
        protectedFileStates.fetched(channelId, messageId, after.file);
      }
      tries.resolved(id, after, Date.now());
    } catch (error) {
      tries.rejected(id, error, pressed, unavailable, Date.now());
      if (recheckAfter(error)) recheck();
    }
  }

  async function save() {
    const bridge = props.e2ee;
    if (!bridge || saving || chunked() || !canSave()) return;
    saving = true;
    try {
      // false: the save dialog was cancelled
      await bridge.exportProtectedAttachment(
        props.channelId,
        props.messageId,
        props.meta.idx,
      );
    } catch (error) {
      // the bytes may have left this device's cache
      if (recheckAfter(error)) recheck();
      const ui = protectedNoticeForError(error, { op: "download" });
      if (ui.kind === "notice") {
        showError(new Error(fileNotice(ui.notice, ui.max)));
      }
    } finally {
      saving = false;
    }
  }

  /**
   * The preview would not load: the file row shows instead. A chat window on
   * Tauri always lands here (the shell serves the main window only); else the
   * file may have left the cache, so its state is asked for once.
   */
  function previewFailed() {
    setBroken(true);
    if (rechecked) return;
    rechecked = true;
    recheck();
  }

  // Watch for the file coming on screen, only while there is something to
  // fetch. The observer is the owning window's (see ListView2).
  createEffect(() => {
    const el = host();
    if (!el || visible() || chunked() || state() !== "pending") return;
    const view = el.ownerDocument.defaultView;
    if (!view || typeof view.IntersectionObserver !== "function") return;
    const observer = new view.IntersectionObserver(
      (entries: IntersectionObserverEntry[]) => {
        if (entries.some((e) => e.isIntersecting)) setVisible(true);
      },
    );
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  });

  createEffect(() => {
    const wanted = autoFetchWanted({
      state: state(),
      available: props.available,
      allowed: props.allowed,
      visible: visible(),
      attempt: attempt(),
      chunked: chunked(),
    });
    if (wanted) void untrack(() => download(false));
  });

  // A file that waited for the channel may go when it is ready again, or when
  // a row shows it again: once per such change, never in a loop.
  createEffect(
    on(
      () => props.allowed,
      (allowed, before) => {
        if (allowed && before !== true) attempts().ready(key());
      },
    ),
  );

  createEffect(() => {
    if (protectedFileState(file()) === "unavailable") {
      attempts().sawUnavailable(key(), Date.now());
    }
  });

  createEffect(() => {
    const wait = nextWakeMs({
      heldMs: heldMs(),
      day: attempt().day,
      now: now(),
    });
    if (wait === null) return;
    const timer = setTimeout(() => setNow(Date.now()), wait);
    onCleanup(() => clearTimeout(timer));
  });

  /** The state line: the last refusal, else the state's own copy. */
  const hint = () => {
    const refused = refusal();
    // a 429's wait is named only while it runs, with what is left of it
    if (refused && held()) {
      const left = refused.max === null ? null : Math.ceil(heldMs() / 1000);
      return fileNotice(refused.notice, left);
    }
    if (refused && refused.retryAt === null) {
      return fileNotice(refused.notice, refused.max);
    }
    // a preview that would not load, with no Save to fall back on
    if (broken() && state() === "ready" && !canSave()) {
      return fileStateCopy("type_unsupported");
    }
    // the size picks the line of a large file that came too early
    return fileStateCopy(state(), props.meta.size);
  };
  /** Read out only after a press here, and never each second of a wait. */
  const hintRole = () => (asked() && !held() ? "status" : undefined);

  const downloadLabel = () => {
    const file = name();
    return retries() ? t`Try to download ${file} again` : t`Download ${file}`;
  };
  const saveLabel = () => {
    const file = name();
    return t`Save ${file}`;
  };
  const tone = (): FileTone => {
    const refused = refusal();
    return refused ? refusalTone(refused.notice) : fileTone(state());
  };

  const contextMenu = () => (
    <MessageContextMenu
      message={props.message}
      reactPicker={reactPicker}
      encryptedFile={
        canSave()
          ? {
              isImage: false,
              copyImage: () => undefined,
              save: () => void save(),
            }
          : undefined
      }
    />
  );

  return (
    <div ref={setHost} class={slot} data-protected-file={state()}>
      <Switch
        fallback={
          <FileCard tone={tone()} aria-busy={state() === "downloading"}>
            <Symbol>{glyph(tone(), state() === "downloading")}</Symbol>
            <Details>
              <FileName dir="auto">{name()}</FileName>
              <Hint>{humanSize()}</Hint>
              <Show when={hint()}>
                {(text) => <Hint role={hintRole()}>{text()}</Hint>}
              </Show>
            </Details>
            <Show when={canFetch()}>
              <CardAction
                type="button"
                aria-label={downloadLabel()}
                title={downloadLabel()}
                disabled={held()}
                onClick={() => void download(true)}
              >
                <Symbol>{retries() ? "refresh" : "download"}</Symbol>
              </CardAction>
            </Show>
            <Show when={canSave()}>
              <CardAction
                type="button"
                aria-label={saveLabel()}
                title={saveLabel()}
                onClick={() => void save()}
              >
                <Symbol>download</Symbol>
              </CardAction>
            </Show>
          </FileCard>
        }
      >
        <Match when={card()}>
          {(chunkedCard) => (
            <ChunkedFileCard
              e2ee={chunkedCard().bridge}
              target={target()}
              name={name()}
              size={props.meta.size}
              arrivedTooEarly={chunkedCard().arrivedTooEarly}
            />
          )}
        </Match>
        <Match when={previewOf("image")}>
          {(src) => (
            <div class={mediaHost}>
              <img
                class={media}
                style={{ cursor: "pointer" }}
                loading="lazy"
                alt={name()}
                src={src()}
                onError={previewFailed}
                onClick={() => {
                  // The viewer closes once the message is gone (deleted,
                  // taken down), however long it outlives this row
                  const messages = client().messages;
                  const messageId = props.messageId;
                  openModal({
                    type: "image_viewer",
                    encrypted: {
                      url: src(),
                      filename: name(),
                      humanReadableSize: humanSize(),
                      // without one the viewer has no save button
                      onSave: canSave() ? () => void save() : undefined,
                      gone: messages.has(messageId)
                        ? () => !messages.has(messageId)
                        : undefined,
                    },
                  });
                }}
                use:floating={{ contextMenu }}
              />
              <Show when={canSave()}>
                <MediaSaveButton
                  label={saveLabel()}
                  onSave={() => void save()}
                />
              </Show>
            </div>
          )}
        </Match>
        <Match when={previewOf("video")}>
          {(src) => (
            <div class={mediaHost}>
              <video
                class={media}
                controls
                playsinline
                preload="metadata"
                src={src()}
                onError={previewFailed}
                use:floating={{ contextMenu }}
              />
              <Show when={canSave()}>
                <MediaSaveButton
                  video
                  label={saveLabel()}
                  onSave={() => void save()}
                />
              </Show>
            </div>
          )}
        </Match>
        <Match when={previewOf("audio")}>
          {(src) => (
            <FileCard tone="card">
              <Details>
                <FileName dir="auto">{name()}</FileName>
                <audio
                  class={audio}
                  controls
                  src={src()}
                  onError={previewFailed}
                  use:floating={{ contextMenu }}
                />
              </Details>
              <Show when={canSave()}>
                <CardAction
                  type="button"
                  aria-label={saveLabel()}
                  title={saveLabel()}
                  onClick={() => void save()}
                >
                  <Symbol>download</Symbol>
                </CardAction>
              </Show>
            </FileCard>
          )}
        </Match>
      </Switch>
    </div>
  );
}

/** The row's glyph; never the red marker's. */
function glyph(tone: FileTone, busy: boolean): string {
  if (busy) return "progress_activity";
  switch (tone) {
    case "quiet":
      return "cloud_off";
    case "problem":
      return "error";
    default:
      return "lock";
  }
}

const list = css({
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-sm)",
  minWidth: 0,
  maxWidth: "100%",
  marginTop: "var(--gap-xs)",
});

const slot = css({
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
  maxWidth: "100%",
});

/** Same box as EncryptedAttachment's inline picture or video. */
const mediaHost = css({
  position: "relative",
  // keeps the button from stacking above the message toolbar
  isolation: "isolate",
  alignSelf: "flex-start",
  width: "fit-content",
  maxWidth: "min(420px, 100%)",
});

const media = css({
  display: "block",
  width: "auto",
  height: "auto",
  objectFit: "contain",
  maxWidth: "100%",
  maxHeight: "420px",
  borderRadius: "var(--borderRadius-md)",
});

/** A player is wider than a narrow window by itself. */
const audio = css({
  maxWidth: "100%",
});

const FileCard = styled("div", {
  base: {
    display: "flex",
    gap: "var(--gap-md)",
    alignItems: "center",
    width: "fit-content",
    maxWidth: "min(420px, 100%)",
    padding: "var(--gap-md)",
    borderRadius: "var(--borderRadius-lg)",
  },
  variants: {
    tone: {
      // same deep purple as the DM card
      card: {
        color: "white",
        background: "#2E1A5E",
      },
      quiet: {
        color: "var(--md-sys-color-on-surface-variant)",
        background: "var(--md-sys-color-surface-container-high)",
      },
      problem: {
        color: "var(--md-sys-color-on-surface)",
        background: "var(--md-sys-color-surface-container-high)",
        border: "1px solid var(--md-sys-color-outline)",
      },
    },
  },
});

const CardAction = styled("button", {
  base: {
    appearance: "none",
    border: 0,
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
    cursor: "pointer",
    padding: "var(--gap-sm)",
    borderRadius: "var(--borderRadius-full)",

    // brand orange, matching the plaintext card's download button
    background: "#FF8A00",
    color: "#2E1A5E",

    "&:hover": {
      background: "#FFA333",
    },
    "&:disabled": {
      cursor: "default",
      opacity: 0.5,
    },
  },
});

const Details = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-xs)",
    minWidth: 0,
  },
});

/** Untrusted text: isolated so it can't reorder what is around it. */
const FileName = styled("span", {
  base: {
    overflowWrap: "anywhere",
    unicodeBidi: "isolate",
    textAlign: "match-parent",
  },
});

const Hint = styled("span", {
  base: {
    fontSize: "12px",
    opacity: 0.8,
  },
});

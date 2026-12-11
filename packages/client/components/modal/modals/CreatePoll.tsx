import { Index, Show, createMemo, createSignal, onMount } from "solid-js";

import { createFormControl, createFormGroup } from "solid-forms";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { EncryptedOnlyBlockedError } from "stoat.js";
import { styled } from "styled-system/jsx";

import { useClient, useE2EE } from "@revolt/client";
import { dmMarks } from "@revolt/client/dmMarks";
import {
  buildPlainWriteInput,
  settleDmMarksFor,
} from "@revolt/client/encryptedOnlyGuard";
import { useError } from "@revolt/i18n";
import { useState } from "@revolt/state";
import { Column, Dialog, DialogProps, Form2, IconButton, MenuItem } from "@revolt/ui";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import { useModals } from "..";
import { Modals } from "../types";

import { writeRefusal } from "./encryptedOnlyModals";

/** Server-enforced answer limits */
const MIN_ANSWERS = 2;
const MAX_ANSWERS = 10;

/**
 * Modal to create a poll in a channel. The server assembles the message
 * and counts votes authoritatively; results stay hidden until you vote.
 */
export function CreatePollModal(
  props: DialogProps & Modals & { type: "create_poll" },
) {
  const { t } = useLingui();
  const client = useClient();
  const state = useState();
  const e2ee = useE2EE();
  const err = useError();
  const { showError } = useModals();

  // Encrypted-only chats: a poll is server-counted plaintext, so it is
  // refused wherever the policy refuses that, with the reason in words
  // (a direct message that looks encrypted counts as marked until the
  // marks answer, so they are asked on open and again at submit)
  const blockedNow = () =>
    writeRefusal(
      "poll",
      buildPlainWriteInput(client(), props.channel, { kind: "poll" }),
    );
  const blocked = createMemo(blockedNow);
  onMount(() => void dmMarks().confirmOff());

  const group = createFormGroup({
    question: createFormControl("", { required: true }),
    duration: createFormControl("24"),
  });

  const [answers, setAnswers] = createSignal<string[]>(["", ""]);
  const [multiselect, setMultiselect] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  // Why the last submit was refused before anything was sent
  const [refused, setRefused] = createSignal<"encrypted" | "unverified" | null>(
    null,
  );

  function setAnswer(index: number, value: string) {
    setAnswers((current) =>
      current.map((answer, i) => (i === index ? value : answer)),
    );
  }

  function addAnswer() {
    setAnswers((current) =>
      current.length >= MAX_ANSWERS ? current : [...current, ""],
    );
  }

  function removeAnswer(index: number) {
    setAnswers((current) =>
      current.length <= MIN_ANSWERS
        ? current
        : current.filter((_, i) => i !== index),
    );
  }

  const validAnswers = () =>
    answers()
      .map((answer) => answer.trim())
      .filter((answer) => answer.length > 0);

  const canSubmit = () =>
    !pending() &&
    !blocked() &&
    group.controls.question.value.trim().length > 0 &&
    validAnswers().length >= MIN_ANSWERS &&
    // No blank rows in between — every present row must be filled
    validAnswers().length === answers().length;

  /**
   * A poll is server-counted plaintext, so it is only created where new
   * content may leave the device unencrypted. The composer hides the action
   * otherwise, but that gate was read when this modal opened; this awaits a
   * fresh native verdict at submit time. Allowed only on web (no E2EE), for
   * a channel that can never be E2EE (null) or a plaintext verdict. Any
   * other value, including undefined and an unconfirmed group, and any
   * native error, refuses.
   */
  async function encryptionCheck(): Promise<
    "allowed" | "encrypted" | "unverified"
  > {
    try {
      const mode = e2ee
        ? await e2ee.sendModeNowFor(props.channel, { proof: true })
        : null;
      return !e2ee || mode === null || mode === "plaintext"
        ? "allowed"
        : "encrypted";
    } catch {
      return "unverified";
    }
  }

  async function onSubmit() {
    if (!canSubmit()) return;
    setPending(true);
    setRefused(null);
    try {
      // The policy again once the marks answered (bounded), before any
      // native call or request
      await settleDmMarksFor(client(), props.channel, "poll");
      const reason = blockedNow();
      if (reason) {
        showError(new EncryptedOnlyBlockedError(reason));
        return;
      }
      const check = await encryptionCheck();
      if (check !== "allowed") {
        // Nothing was sent; the modal stays open with the input intact
        setRefused(check);
        return;
      }
      // A disappearing timer is picked in this chat's composer, and a poll
      // cannot carry one: refused, never sent untimed. The composer hides
      // the action then; this is the second key, right before the request.
      if (state.draft.draftTimer(props.channel.id) !== null) {
        showError(new Error(t`This message could not be sent with a timer.`));
        return;
      }
      await props.channel.createPoll({
        question: group.controls.question.value.trim(),
        answers: validAnswers().map((text) => ({ text })),
        allow_multiselect: multiselect(),
        duration_hours: Number(group.controls.duration.value),
      });
      props.onClose();
    } catch (error) {
      showError(error);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title={<Trans>Create poll</Trans>}
      actions={[
        { text: <Trans>Close</Trans> },
        {
          text: <Trans>Create</Trans>,
          onClick: () => {
            void onSubmit();
            return false;
          },
          isDisabled: !canSubmit(),
        },
      ]}
      isDisabled={pending()}
    >
      <Column>
        <Form2.TextField
          minlength={1}
          maxlength={300}
          counter
          name="question"
          control={group.controls.question}
          label={t`Question`}
        />

        <Column gap="sm">
          <FieldLabel>
            <Trans>Answers</Trans>
          </FieldLabel>
          {/* Index (not For): the answer strings mutate on every keystroke,
              and For keys rows by value — it would destroy and recreate the
              input node each letter, dropping focus. Index keys by position,
              so the node persists and only its value updates. */}
          <Index each={answers()}>
            {(answer, index) => (
              <AnswerRow>
                <AnswerInput
                  value={answer()}
                  maxlength={100}
                  placeholder={t`Answer ${index + 1}`}
                  onInput={(event) =>
                    setAnswer(index, event.currentTarget.value)
                  }
                />
                <Show when={answers().length > MIN_ANSWERS}>
                  <IconButton onPress={() => removeAnswer(index)}>
                    <Symbol>close</Symbol>
                  </IconButton>
                </Show>
              </AnswerRow>
            )}
          </Index>
          <Show when={answers().length < MAX_ANSWERS}>
            <AddAnswer type="button" onClick={addAnswer}>
              <Symbol>add</Symbol> <Trans>Add answer</Trans>
            </AddAnswer>
          </Show>
        </Column>

        <ToggleRow onClick={() => setMultiselect((v) => !v)}>
          <ToggleBox data-checked={multiselect() || undefined}>
            <Show when={multiselect()}>
              <Symbol size={16}>check</Symbol>
            </Show>
          </ToggleBox>
          <Trans>Allow multiple answers</Trans>
        </ToggleRow>

        <Form2.Select label={t`Poll duration`} control={group.controls.duration}>
          <MenuItem value="1">
            <Trans>1 hour</Trans>
          </MenuItem>
          <MenuItem value="4">
            <Trans>4 hours</Trans>
          </MenuItem>
          <MenuItem value="8">
            <Trans>8 hours</Trans>
          </MenuItem>
          <MenuItem value="24">
            <Trans>24 hours</Trans>
          </MenuItem>
          <MenuItem value="72">
            <Trans>3 days</Trans>
          </MenuItem>
          <MenuItem value="168">
            <Trans>1 week</Trans>
          </MenuItem>
          <MenuItem value="336">
            <Trans>2 weeks</Trans>
          </MenuItem>
          <MenuItem value="768">
            <Trans>32 days</Trans>
          </MenuItem>
        </Form2.Select>

        <Show
          when={
            props.channel.type === "DirectMessage" ||
            props.channel.type === "Group"
          }
        >
          <Notice>
            <Symbol size={16}>info</Symbol>
            <Trans>
              Polls are counted by the server and are never end-to-end
              encrypted — the question, answers and votes are visible to it.
            </Trans>
          </Notice>
        </Show>

        <Show when={blocked()}>
          {(reason) => (
            <ErrorNotice role="alert">
              <Symbol size={16}>lock</Symbol>
              {err(new EncryptedOnlyBlockedError(reason()))}
            </ErrorNotice>
          )}
        </Show>

        <Show when={refused()}>
          {(reason) => (
            <ErrorNotice role="alert">
              <Symbol size={16}>error</Symbol>
              {reason() === "unverified"
                ? t`Encryption status could not be verified. Nothing was sent.`
                : t`Polls are not available in encrypted conversations — votes are counted by the server.`}
            </ErrorNotice>
          )}
        </Show>
      </Column>
    </Dialog>
  );
}

const FieldLabel = styled("span", {
  base: {
    fontSize: "0.8125rem",
    fontWeight: "600",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const AnswerRow = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
  },
});

const AnswerInput = styled("input", {
  base: {
    flexGrow: 1,
    padding: "10px 12px",
    borderRadius: "8px",
    background: "var(--md-sys-color-surface-container-high)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "0.9rem",
    "&:focus": {
      outline: "none",
      borderColor: "var(--md-sys-color-primary)",
    },
  },
});

const AddAnswer = styled("button", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    width: "fit-content",
    padding: "6px 12px",
    borderRadius: "var(--borderRadius-full)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    cursor: "pointer",
    fontSize: "0.8125rem",
  },
});

const ToggleRow = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-md)",
    cursor: "pointer",
    userSelect: "none",
    fontSize: "0.9rem",
  },
});

const ToggleBox = styled("div", {
  base: {
    width: "20px",
    height: "20px",
    borderRadius: "6px",
    display: "grid",
    placeItems: "center",
    border: "2px solid var(--md-sys-color-outline)",
    color: "var(--md-sys-color-on-primary)",
    flexShrink: 0,
    "&[data-checked]": {
      background: "var(--md-sys-color-primary)",
      borderColor: "var(--md-sys-color-primary)",
    },
  },
});

const Notice = styled("div", {
  base: {
    display: "flex",
    gap: "var(--gap-sm)",
    alignItems: "flex-start",
    padding: "10px 12px",
    borderRadius: "8px",
    fontSize: "0.8125rem",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const ErrorNotice = styled("div", {
  base: {
    display: "flex",
    gap: "var(--gap-sm)",
    alignItems: "flex-start",
    padding: "10px 12px",
    borderRadius: "8px",
    fontSize: "0.8125rem",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
  },
});

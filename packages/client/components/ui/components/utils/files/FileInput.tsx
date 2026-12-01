import { useLingui } from "@lingui-solid/solid/macro";
import { Match, Show, Switch, splitProps } from "solid-js";

import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import MdClose from "@material-design-icons/svg/filled/close.svg?component-solid";

import { Button, Ripple } from "../../design";
import { Row } from "../../layout";

interface Props {
  /**
   * Currently selected file(s),
   * a URL for a preview,
   * or no file at all.
   */
  file: File[] | string | null;

  /**
   * Callback for selected file(s)
   *
   * Your consumer code should perform
   * additional validation such as file size.
   * @param files Selected File(s)
   */
  onFiles: (files: File[] | null) => void;

  /**
   * Whether to accept multiple files
   */
  multiple?: false;

  /**
   * What type of files to accept (any HTML input `accept` string; the image
   * preview UI renders whenever the list admits images, others get a plain
   * picker)
   */
  accept?: string;

  imageAspect?: string;
  imageRounded?: boolean;
  imageJustify?: boolean;
  allowRemoval?: boolean;

  required: boolean;
  disabled: boolean;
}

/**
 * Form element for collecting files
 */
export function FileInput(props: Props) {
  const [local, remote] = splitProps(props, ["file", "onFiles", "multiple"]);
  const { t } = useLingui();
  let inputRef: HTMLInputElement | undefined;

  /**
   * Handle file selection
   */
  function onChange(e: Event & { currentTarget: HTMLInputElement }) {
    console.info(e.currentTarget);
    if (e.currentTarget.files) {
      // NB. need to help out with the reactivity by
      //     first removing the array, and then setting
      //     the new one; otherwise no update! ¯\_(ツ)_/¯
      local.onFiles(null);
      local.onFiles([...e.currentTarget.files]);
    }
  }

  /**
   * Handle clear
   */
  function onClear() {
    inputRef!.value = null!;
    local.onFiles(null);
  }

  /**
   * Name of the selected file, for the plain (non-image) picker
   */
  function fileName() {
    return Array.isArray(local.file) ? local.file[0]?.name : undefined;
  }

  function imageSrc() {
    if (typeof local.file === "string") {
      return local.file;
    } else if (Array.isArray(local.file)) {
      // purportedly, we don't need to revoke:
      // https://stackoverflow.com/a/49346614
      return URL.createObjectURL(local.file[0]);
    } else {
      return "";
    }
  }

  /**
   * Whether `accept` admits images at all.
   *
   * Deliberately not an exact match on "image/*": the sticker upload accepts
   * "image/*,application/json" (Lottie), and an exact check dropped it to the
   * bare <input type="file"> fallback. That control is both unstyled and
   * natively wide, which is what pushed the sticker form off the side of the
   * panel on narrow screens.
   */
  function acceptsImages() {
    return (props.accept ?? "")
      .split(",")
      .some((type) => type.trim().startsWith("image/"));
  }

  /**
   * Whether the current selection can actually be shown as an image.
   *
   * `accept` may admit non-image files, which would otherwise render as a
   * broken <img> in the preview.
   */
  function previewable() {
    if (typeof local.file === "string") return true;
    if (Array.isArray(local.file)) {
      return local.file[0]?.type.startsWith("image/") ?? false;
    }
    return false;
  }

  return (
    <Switch
      fallback={
        <>
          {/* The native control is hidden: it cannot be styled and reads as
              plain text ("Choose file No file chosen") in the dark theme. */}
          <input
            ref={inputRef}
            type="file"
            class={css({
              display: "none",
            })}
            onChange={onChange}
            {...remote}
          />
          <Row align gap="md">
            <Button
              variant="tonal"
              onPress={() => inputRef!.click()}
              isDisabled={props.disabled}
            >
              {t`Add files`}
            </Button>
            <span
              class={css({
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              })}
            >
              {fileName() ?? t`No files`}
            </span>
            <Show when={local.file?.length || 0 > 0}>
              <Button
                size="icon"
                variant="text"
                onPress={onClear}
                isDisabled={!props.file}
              >
                X
              </Button>
            </Show>
          </Row>
        </>
      }
    >
      <Match when={acceptsImages()}>
        <input
          type="file"
          ref={inputRef}
          class={css({
            display: "none",
          })}
          onChange={onChange}
          {...remote}
        />
        <Row align justify={props.imageJustify ?? true} gap="lg">
          <ImagePreview
            onClick={() => inputRef!.click()}
            style={{
              "aspect-ratio": props.imageAspect ?? "1/1",
            }}
            rounded={props.imageRounded ?? true}
          >
            <Ripple />
            <Show when={local.file && previewable()}>
              <img src={imageSrc()} />
            </Show>
          </ImagePreview>
          <Show when={props.allowRemoval !== false}>
            <Button
              size="icon"
              variant="text"
              onPress={onClear}
              isDisabled={!props.file}
            >
              <MdClose />
            </Button>
          </Show>
        </Row>
      </Match>
    </Switch>
  );
}

const ImagePreview = styled("div", {
  base: {
    cursor: "pointer",
    position: "relative",
    height: "96px",

    backgroundColor: "var(--md-sys-color-surface-dim)",

    "& img": {
      display: "block",
      height: "100%",
      width: "100%",

      objectFit: "cover",
    },
  },
  variants: {
    rounded: {
      true: {
        borderRadius: "50%",

        "& img": {
          borderRadius: "50%",
        },
      },
      false: {
        borderRadius: "var(--borderRadius-lg)",

        "& img": {
          borderRadius: "var(--borderRadius-lg)",
        },
      },
    },
  },
});

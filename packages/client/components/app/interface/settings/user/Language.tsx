import {
  For,
  Match,
  Show,
  Switch,
  createMemo,
  createSignal,
  createUniqueId,
} from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { TRANSLATE_LANGUAGES, translateLanguageName } from "@revolt/common";
import {
  type DeviceTranslationHandle,
  clearPackHint,
  deviceTranslation,
  deviceTranslationAvailable,
} from "@revolt/common/lib/deviceTranslation/bootstrap";
import type { PackStore } from "@revolt/common/lib/deviceTranslation/packStore";
import {
  googleTranslateAllowed,
  purgeSensitive,
} from "@revolt/common/lib/translation";
import { Language, Languages, browserPreferredLanguage } from "@revolt/i18n";
import type { LanguageEntry } from "@revolt/i18n/Languages";
import { timeLocale } from "@revolt/i18n/dayjs";
import { UnicodeEmoji } from "@revolt/markdown/emoji";
import { captionBroadcastSupported, captionSttEngineKind } from "@revolt/rtc";
import { useState } from "@revolt/state";
import type { TranslationEngine } from "@revolt/state/stores/Settings";
import {
  Button,
  CategoryButton,
  CategorySelectOption,
  Checkbox,
  CircularProgress,
  Column,
  Row,
  Time,
  iconSize,
} from "@revolt/ui";
import { humanFileSize } from "@revolt/ui/components/utils";

import MdErrorFill from "@material-design-icons/svg/filled/error.svg?component-solid";
import MdVerifiedFill from "@material-design-icons/svg/filled/verified.svg?component-solid";
import MdCalendarMonth from "@material-design-icons/svg/outlined/calendar_month.svg?component-solid";
import MdComputer from "@material-design-icons/svg/outlined/computer.svg?component-solid";
import MdDownload from "@material-design-icons/svg/outlined/download.svg?component-solid";
import MdLanguage from "@material-design-icons/svg/outlined/language.svg?component-solid";
import MdMic from "@material-design-icons/svg/outlined/mic.svg?component-solid";
import MdRecordVoiceOver from "@material-design-icons/svg/outlined/record_voice_over.svg?component-solid";
import MdSchedule from "@material-design-icons/svg/outlined/schedule.svg?component-solid";
import MdSubtitles from "@material-design-icons/svg/outlined/subtitles.svg?component-solid";
import MdTranslate from "@material-design-icons/svg/outlined/translate.svg?component-solid";
import MdVolumeUp from "@material-design-icons/svg/outlined/volume_up.svg?component-solid";

/**
 * Language
 */
export function LanguageSettings() {
  return (
    <Column gap="lg">
      <CategoryButton.Group>
        <PickLanguage />
        {/* <ConfigureRTL /> */}
      </CategoryButton.Group>
      <CategoryButton.Group>
        <PickDateFormat />
        <PickTimeFormat />
      </CategoryButton.Group>
      {/* Translation needs an engine: Google where the build allows it, or
          the one that runs on this device. With neither there is nothing to
          configure. */}
      <Show when={translationOffered()}>
        <CategoryButton.Group>
          <ToggleMessageTranslation />
          {/* A choice only exists where both engines do */}
          <Show when={googleTranslateAllowed() && deviceTranslationAvailable()}>
            <PickTranslationEngine />
          </Show>
          <PickTranslationLanguage />
        </CategoryButton.Group>
        <Show when={deviceTranslationAvailable()}>
          <LanguagePacks />
        </Show>
      </Show>
      <CategoryButton.Group>
        <ToggleCallCaptions />
        <Show when={translationOffered()}>
          <PickCaptionLanguage />
        </Show>
        <PickSpokenLanguage />
        <ToggleSpeakCaptions />
      </CategoryButton.Group>
      <CategoryButton.Group>
        <PickTranscriptionLanguage />
      </CategoryButton.Group>
    </Column>
  );
}

/**
 * Whether this build and device have any translation engine at all
 */
function translationOffered(): boolean {
  return googleTranslateAllowed() || deviceTranslationAvailable();
}

const RE_LANG = /_/g;

/**
 * Languages whose catalogs are actually translated. The rest of the list
 * renders almost entirely in English and reads as broken, so those entries
 * stay hidden until their catalogs are filled — add them back here then.
 * A user already on a hidden language keeps it in the list so their current
 * selection stays visible and they can switch away from it.
 */
const READY_LANGUAGES: Language[] = [
  Language.ENGLISH,
  Language.ENGLISH_STUPEFIED,
  Language.PORTUGUESE_BRAZIL,
  Language.SPANISH,
  Language.SPANISH_LATIN_AMERICA,
];

/**
 * Pick user's preferred language
 */
function PickLanguage() {
  const { locale } = useState();
  const { i18n } = useLingui();

  //@ts-expect-error unfilled object
  const langOpts: { [k in Language]: CategorySelectOption } = {};
  const langIds = (Object.keys(Languages) as Language[]).filter(
    (id) => READY_LANGUAGES.includes(id) || id === (i18n().locale as Language),
  );

  //Move user's system language to top
  //TODO: Make browserPreferredLanguage() reactive, then make langOpts a memo
  const prefLang = browserPreferredLanguage();
  if (prefLang) {
    const prefIdx = langIds.findIndex(
      (id) => id.replace(RE_LANG, "-") === prefLang,
    );
    if (prefIdx !== -1) langIds.unshift(langIds.splice(prefIdx, 1)[0]);
  }

  //Generate language dict
  let id: Language, lang: LanguageEntry;
  for (id of langIds) {
    lang = Languages[id];
    langOpts[id] = {
      title: (
        <Row>
          {lang.display}{" "}
          {lang.verified && (
            <MdVerifiedFill
              {...iconSize(18)}
              fill="var(--md-sys-color-on-surface)"
            />
          )}{" "}
          {lang.incomplete && (
            <MdErrorFill
              {...iconSize(18)}
              fill="var(--md-sys-color-on-surface)"
            />
          )}
        </Row>
      ),
      shortDesc: lang.display,
      icon: <UnicodeEmoji emoji={lang.emoji} />,
    };
  }

  return (
    <CategoryButton.Select
      icon={<MdLanguage {...iconSize(22)} />}
      title={<Trans>Select your language</Trans>}
      value={i18n().locale as Language}
      options={langOpts}
      onUpdate={(id) => locale.switch(id)}
    />
  );
}

/**
 * Toggle automatic translation of other people's messages
 */
function ToggleMessageTranslation() {
  const state = useState();

  /**
   * Where Google is the only engine there is no engine picker, and the picker
   * is what says where message text goes. This description has to say it
   * instead. Without an engine on this device, encrypted messages are not
   * translated at all.
   */
  const googleOnly = () =>
    googleTranslateAllowed() && !deviceTranslationAvailable();

  return (
    <CategoryButton
      icon={<MdTranslate {...iconSize(22)} />}
      description={
        <Show
          when={googleOnly()}
          fallback={
            <Trans>
              Translate messages written in another language. Your own messages
              are never translated.
            </Trans>
          }
        >
          <Trans>
            Automatically detect and translate messages sent by other people.
            Message text is sent to Google Translate; encrypted messages are
            never translated.
          </Trans>
        </Show>
      }
      action={
        <Checkbox
          checked={state.settings.getValue("translation:enabled") ?? false}
          onChange={(event) =>
            state.settings.setValue(
              "translation:enabled",
              event.currentTarget.checked,
            )
          }
        />
      }
      onClick={() =>
        state.settings.setValue(
          "translation:enabled",
          !state.settings.getValue("translation:enabled"),
        )
      }
    >
      <Trans>Translate messages</Trans>
    </CategoryButton>
  );
}

/**
 * Pick which engine translates unencrypted text
 */
function PickTranslationEngine() {
  const state = useState();
  const { t } = useLingui();

  /**
   * Built inside the JSX below so the labels follow the app language
   */
  const options = (): Record<TranslationEngine, CategorySelectOption> => ({
    device: {
      title: t`On this device (beta)`,
      shortDesc: t`On this device (beta)`,
    },
    google: {
      title: t`Google Translate`,
      shortDesc: t`Google Translate`,
    },
  });

  return (
    <>
      <CategoryButton.Select
        icon={<MdComputer {...iconSize(22)} />}
        title={<Trans>Translate with</Trans>}
        value={state.settings.getValue("translation:engine")}
        options={options()}
        onUpdate={(engine) =>
          state.settings.setValue("translation:engine", engine)
        }
      />
      <CategoryButton
        icon="blank"
        description={
          <Trans>
            On this device: messages are translated on your computer and never
            leave it. This also works for encrypted messages. Google Translate:
            unencrypted messages are sent to Google. Encrypted messages are
            never sent to Google. The same choice applies to call captions shown
            on this device.
          </Trans>
        }
      />
    </>
  );
}

/**
 * The languages a translation target picker offers.
 *
 * Google translates into every language in the list. The on-device engine
 * only translates into English and the languages whose pack is installed, so
 * with that engine the list is cut down to those: offering the rest would be
 * offering something that silently does nothing. A target chosen earlier that
 * has no pack stays in the list, marked, so the picker still shows what is
 * stored and the user can see why nothing is being translated.
 */
function useTranslationTargets(stored: () => string) {
  const state = useState();
  const { t } = useLingui();

  const targets = createMemo(() => {
    const onDevice = state.settings.getValue("translation:engine") === "device";
    const installed = onDevice ? (deviceTranslation()?.installed() ?? []) : [];
    const current = stored();

    const options: Record<string, CategorySelectOption> = {};
    for (const [code, language] of TRANSLATE_LANGUAGES) {
      let label: string = language;
      if (onDevice && code !== "en" && !installed.includes(code)) {
        if (code !== current) continue;
        label = t`${language} (No language pack)`;
      }
      options[code] = {
        title: label,
        shortDesc: label,
      };
    }
    return options;
  });
  return targets;
}

/**
 * Pick the target language for automatic message translation
 */
function PickTranslationLanguage() {
  const state = useState();

  const target = () =>
    (state.settings.getValue("translation:target") as string) ?? "en";
  const options = useTranslationTargets(target);

  return (
    <CategoryButton.Select
      icon={<MdLanguage {...iconSize(22)} />}
      title={<Trans>Translate messages to</Trans>}
      value={target()}
      options={options()}
      onUpdate={(code) =>
        state.settings.setValue("translation:target", code as string)
      }
    />
  );
}

/**
 * Downloads that are running, by language.
 *
 * Kept outside any component on purpose: a pack is tens of megabytes, and a
 * download must carry on when the user leaves this page. Coming back finds
 * the controller here, so the row can still cancel it.
 */
const packDownloads = new Map<string, AbortController>();

/**
 * Languages whose last download failed. Outside the component for the same
 * reason: a download that fails while the page is closed should still say so
 * when the page is opened again.
 */
const [failedPacks, setFailedPacks] = createSignal<readonly string[]>([]);

function markPackFailed(lang: string, failed: boolean): void {
  setFailedPacks((current) => {
    if (current.includes(lang) === failed) return current;
    return failed
      ? [...current, lang]
      : current.filter((entry) => entry !== lang);
  });
}

function startPackDownload(store: PackStore, lang: string): void {
  markPackFailed(lang, false);

  const controller = new AbortController();
  packDownloads.set(lang, controller);

  const settle = (result: "installed" | "failed" | "aborted") => {
    // A newer download of the same pack owns the entry by now.
    if (packDownloads.get(lang) === controller) packDownloads.delete(lang);
    if (result === "installed") clearPackHint();
    else if (result === "failed") markPackFailed(lang, true);
  };

  void store
    .download(lang, controller.signal)
    .then(settle, () => settle("failed"));
}

function cancelPackDownload(store: PackStore, lang: string): void {
  markPackFailed(lang, false);

  const controller = packDownloads.get(lang);
  if (controller) {
    controller.abort();
    return;
  }
  // A download this page did not start has no controller here. Removing the
  // pack stops it all the same.
  store.remove(lang).catch(() => undefined);
}

function deletePack(store: PackStore, lang: string): void {
  markPackFailed(lang, false);
  // The store reports the pack as gone whether or not every file could be
  // deleted; there is no failure for the user to act on.
  store.remove(lang).catch(() => undefined);
  // Translations of private messages made with this pack are still
  // remembered. The store has marked the pack as gone by now, so nothing new
  // is made with it, and forgetting the remembered ones here means a deleted
  // pack stops translating straight away.
  purgeSensitive();
}

/**
 * The language packs the on-device engine translates with
 */
function LanguagePacks() {
  // Asked once: the handle is the same object for the whole session, and
  // asking is what builds the pack store the first time.
  const handle = deviceTranslation();

  const languages = () => handle?.statuses().map((status) => status.lang) ?? [];

  return (
    <Show when={handle}>
      {(ready) => (
        <CategoryButton.Group>
          <CategoryButton
            icon={<MdDownload {...iconSize(22)} />}
            description={
              <Trans>
                English is built in. Other languages translate through English.
              </Trans>
            }
          >
            <Trans>Language packs (beta)</Trans>
          </CategoryButton>
          {/* Keyed by language code, not by status object: the store hands
              out new objects on every progress step, and rebuilding a row
              would take the keyboard focus off its button. */}
          <For each={languages()}>
            {(lang) => <LanguagePackRow handle={ready()} lang={lang} />}
          </For>
          <CategoryButton
            icon="blank"
            description={
              <Trans>
                Downloading a language pack tells Sloga's server which language
                you chose. Packs stay on this device.
              </Trans>
            }
          />
        </CategoryButton.Group>
      )}
    </Show>
  );
}

/**
 * One language pack: its size, its state, and the one thing to do with it
 */
function LanguagePackRow(props: {
  handle: DeviceTranslationHandle;
  lang: string;
}) {
  const { t } = useLingui();
  const nameId = createUniqueId();

  const status = () =>
    props.handle.statuses().find((entry) => entry.lang === props.lang);
  const state = () => status()?.state ?? "absent";

  const stateText = () => {
    const current = state();
    switch (current) {
      case "absent":
        return t`Not downloaded`;
      case "downloading": {
        const percent = Math.round((status()?.progress ?? 0) * 100);
        return t`Downloading… ${percent}%`;
      }
      case "installed":
        return t`Downloaded`;
      case "needs-redownload":
        return t`Needs to be downloaded again`;
      default: {
        const exhaustive: never = current;
        return exhaustive;
      }
    }
  };

  const actionText = () => {
    const current = state();
    switch (current) {
      case "absent":
        return t`Download`;
      case "downloading":
        return t`Cancel`;
      case "installed":
        return t`Delete`;
      case "needs-redownload":
        return t`Download again`;
      default: {
        const exhaustive: never = current;
        return exhaustive;
      }
    }
  };

  /**
   * Reads the state when pressed, not when rendered: the label and the
   * action can never disagree about a pack that changed in between.
   */
  function act() {
    const store = props.handle.store;
    const current = state();
    if (current === "downloading") cancelPackDownload(store, props.lang);
    else if (current === "installed") deletePack(store, props.lang);
    else startPackDownload(store, props.lang);
  }

  return (
    <CategoryButton
      icon="blank"
      description={
        <>
          <PackDetails>
            <span>{humanFileSize(status()?.bytes ?? 0)}</span>
            <span aria-live="polite">{stateText()}</span>
          </PackDetails>
          <Show when={failedPacks().includes(props.lang)}>
            <PackFailure role="alert">
              <Trans>Download failed. Try again.</Trans>
            </PackFailure>
          </Show>
        </>
      }
      action={
        <>
          <Show when={state() === "downloading"}>
            <PackSpinner aria-hidden="true">
              <CircularProgress size={20} />
            </PackSpinner>
          </Show>
          <Button
            size="sm"
            variant={
              state() === "absent" || state() === "needs-redownload"
                ? undefined
                : "text"
            }
            aria-describedby={nameId}
            onPress={act}
          >
            {actionText()}
          </Button>
        </>
      }
    >
      <span id={nameId}>{translateLanguageName(props.lang)}</span>
    </CategoryButton>
  );
}

/**
 * Size and state of a pack, side by side, wrapping on a narrow screen
 */
const PackDetails = styled("span", {
  base: {
    display: "flex",
    flexWrap: "wrap",
    columnGap: "var(--gap-md)",
  },
});

const PackFailure = styled("span", {
  base: {
    display: "block",
    color: "var(--md-sys-color-error)",
  },
});

/**
 * Fixed box for the progress indicator, which otherwise takes the full width
 * of whatever holds it
 */
const PackSpinner = styled("span", {
  base: {
    display: "block",
    position: "relative",
    flexShrink: 0,
    width: "40px",
    height: "40px",
  },
});

/**
 * Toggle translated live captions during voice/video calls
 */
function ToggleCallCaptions() {
  const state = useState();

  /**
   * The engine picked above decides one thing only: what this device does
   * with the captions it shows, other people's and the copy of my own on my
   * tile. It decides nothing about my transcript once it leaves: that is
   * relayed to everyone in the call, and each listener's app translates it
   * with the listener's engine, which may well be Google. The copy must not
   * promise more than the first half.
   *
   * Picking the on-device engine does not mean this device has one, so the
   * two are asked separately. Who transcribes the speech is a separate
   * matter again, and a device that cannot transcribe sends no captions.
   */
  const onDevice = () =>
    state.settings.getValue("translation:engine") === "device";
  const speech = () => captionSttEngineKind();
  const localSpeech = () => speech() === "android";

  return (
    <CategoryButton
      icon={<MdRecordVoiceOver {...iconSize(22)} />}
      description={
        <>
          <Switch>
            <Match when={onDevice()}>
              <Show
                when={deviceTranslationAvailable()}
                fallback={
                  <Trans>
                    Show live captions during voice and video calls. Captions
                    are shown untranslated on this device.
                  </Trans>
                }
              >
                <Trans>
                  Show live captions during voice and video calls, translated
                  into your chosen language. Captions are translated on this
                  device if a language pack is installed. This device does not
                  send caption text to Google Translate.
                </Trans>
              </Show>
              <Switch>
                <Match when={speech() === "android"}>
                  {" "}
                  <Trans>
                    Your speech is transcribed on your device. Your own captions
                    go through Sloga's server to the other people in the call.
                    Their apps translate them with their own setting, which may
                    be Google Translate.
                  </Trans>
                </Match>
                <Match when={speech() === "web"}>
                  {" "}
                  <Trans>
                    Your microphone audio is sent to your browser's speech
                    service (Google) to transcribe it. Your own captions go
                    through Sloga's server to the other people in the call.
                    Their apps translate them with their own setting, which may
                    be Google Translate.
                  </Trans>
                </Match>
              </Switch>{" "}
              <Trans>
                Captions are disabled on end-to-end encrypted calls.
              </Trans>
            </Match>
            <Match when={localSpeech()}>
              <Trans>
                Show live captions during voice and video calls, translated into
                your chosen language. Your speech is transcribed on your device,
                and the text is sent to Google Translate; captions are disabled
                on end-to-end encrypted calls.
              </Trans>
            </Match>
            <Match when={true}>
              <Trans>
                Show live captions during voice and video calls, translated into
                your chosen language. Your microphone audio is sent to your
                browser's speech service (Google) to transcribe it, and the text
                is sent to Google Translate; captions are disabled on end-to-end
                encrypted calls.
              </Trans>
            </Match>
          </Switch>
          <Show when={!captionBroadcastSupported()}>
            {" "}
            <Trans>
              Broadcasting your own captions isn't supported in this app or
              browser — you'll still see other people's captions.
            </Trans>
          </Show>
        </>
      }
      action={
        <Checkbox
          checked={state.settings.getValue("captions:enabled") ?? false}
          onChange={(event) =>
            state.settings.setValue(
              "captions:enabled",
              event.currentTarget.checked,
            )
          }
        />
      }
      onClick={() =>
        state.settings.setValue(
          "captions:enabled",
          !state.settings.getValue("captions:enabled"),
        )
      }
    >
      <Trans>Live call captions</Trans>
    </CategoryButton>
  );
}

/**
 * Pick the language call captions are translated into
 */
function PickCaptionLanguage() {
  const state = useState();

  const target = () =>
    (state.settings.getValue("captions:target") as string) ?? "en";
  const options = useTranslationTargets(target);

  return (
    <CategoryButton.Select
      icon={<MdLanguage {...iconSize(22)} />}
      title={<Trans>Translate captions to</Trans>}
      value={target()}
      options={options()}
      onUpdate={(code) =>
        state.settings.setValue("captions:target", code as string)
      }
    />
  );
}

/**
 * Pick the language I speak, used to transcribe my outgoing captions
 */
function PickSpokenLanguage() {
  const state = useState();
  const { t } = useLingui();

  const options: Record<string, CategorySelectOption> = {
    "": {
      title: t`Automatic`,
      shortDesc: t`Automatic`,
    },
  };
  for (const [code, name] of TRANSLATE_LANGUAGES) {
    options[code] = {
      title: name,
      shortDesc: name,
    };
  }

  return (
    <CategoryButton.Select
      icon={<MdMic {...iconSize(22)} />}
      title={<Trans>My spoken language</Trans>}
      value={(state.settings.getValue("captions:spoken") as string) ?? ""}
      options={options}
      onUpdate={(code) =>
        state.settings.setValue("captions:spoken", code as string)
      }
    />
  );
}

/**
 * Pick the language spoken in calls, for on-device transcription.
 *
 * A hint, not a filter: Whisper detects the language by itself, but telling it
 * up front is both faster and more accurate — and it stops a stray foreign
 * word mid-sentence from flipping the model into transcribing the rest of an
 * utterance as a different language.
 *
 * Separate from the caption spoken-language setting on purpose. That one
 * describes what YOU say, because captions transcribe only your own
 * microphone. This one describes the call, because transcription hears
 * everybody.
 */
function PickTranscriptionLanguage() {
  const state = useState();
  const { t } = useLingui();

  const options: Record<string, CategorySelectOption> = {
    "": {
      title: t`Detect automatically`,
      shortDesc: t`Detect automatically`,
    },
  };
  for (const [code, name] of TRANSLATE_LANGUAGES) {
    options[code] = {
      title: name,
      shortDesc: name,
    };
  }

  return (
    <CategoryButton.Select
      icon={<MdSubtitles {...iconSize(22)} />}
      title={<Trans>Call transcription language</Trans>}
      value={
        (state.settings.getValue("transcription:language") as string) ?? ""
      }
      options={options}
      onUpdate={(code) =>
        state.settings.setValue("transcription:language", code as string)
      }
    />
  );
}

/**
 * Toggle reading translated call captions aloud (on-device TTS)
 */
function ToggleSpeakCaptions() {
  const state = useState();

  return (
    <CategoryButton
      icon={<MdVolumeUp {...iconSize(22)} />}
      description={
        <Trans>
          Also read translated captions aloud using your device's voice. Runs on
          the receiving side and never reads your own captions back to you.
        </Trans>
      }
      action={
        <Checkbox
          checked={state.settings.getValue("captions:speak") ?? false}
          onChange={(event) =>
            state.settings.setValue(
              "captions:speak",
              event.currentTarget.checked,
            )
          }
        />
      }
      onClick={() =>
        state.settings.setValue(
          "captions:speak",
          !state.settings.getValue("captions:speak"),
        )
      }
    >
      <Trans>Speak captions aloud</Trans>
    </CategoryButton>
  );
}

/**
 * Pick user's preferred date format
 */
function PickDateFormat() {
  const { locale } = useState();
  const LastWeek = new Date();
  LastWeek.setDate(LastWeek.getDate() - 7);

  return (
    <CategoryButton.Select
      icon={<MdCalendarMonth {...iconSize(22)} />}
      title={<Trans>Date format</Trans>}
      value={timeLocale()[1].formats.L}
      options={{
        "DD/MM/YYYY": {
          shortDesc: <Trans>Traditional (DD/MM/YYYY)</Trans>,
          description: <Time format="date" value={LastWeek} />,
        },
        "MM/DD/YYYY": {
          shortDesc: <Trans>American (MM/DD/YYYY)</Trans>,
          description: <Time format="dateAmerican" value={LastWeek} />,
        },
        "YYYY-MM-DD": {
          shortDesc: <Trans>ISO Standard (YYYY-MM-DD)</Trans>,
          description: <Time format="iso8601" value={LastWeek} />,
        },
      }}
      onUpdate={(f) => locale.setDateFormat(f)}
    />
  );
}

/**
 * Pick user's preferred time format
 */
function PickTimeFormat() {
  const { locale } = useState();

  return (
    <CategoryButton.Select
      icon={<MdSchedule {...iconSize(22)} />}
      title={<Trans>Time format</Trans>}
      value={timeLocale()[1].formats.LT}
      options={{
        "HH:mm": {
          shortDesc: <Trans>24 hours</Trans>,
          description: <Time format="time24" value={new Date()} />,
        },
        "h:mm A": {
          shortDesc: <Trans>12 hours</Trans>,
          description: <Time format="time12" value={new Date()} />,
        },
      }}
      onUpdate={(f) => locale.setTimeFormat(f)}
    />
  );
}

// /**
//  * Configure right-to-left display
//  */
// function ConfigureRTL() {
//   /**
//    * Determine the current language
//    */
//   const currentLanguage = () => Languages[language()];

//   return (
//     <Switch
//       fallback={
//         <CategoryButton
//           icon={<MdKeyboardTabRtl {...iconSize(22)} />}
//           description={<Trans>Flip the user interface right to left</Trans>}
//           action={<Checkbox />}
//           onClick={() => void 0}
//         >
//           <Trans>Enable RTL layout</Trans>
//         </CategoryButton>
//       }
//     >
//       <Match when={currentLanguage().rtl}>
//         <CategoryButton
//           icon={<MdKeyboardTab {...iconSize(22)} />}
//           description={<Trans>Keep the user interface left to right</Trans>}
//           action={<Checkbox />}
//           onClick={() => void 0}
//         >
//           <Trans>Force LTR layout</Trans>
//         </CategoryButton>
//       </Match>
//     </Switch>
//   );
// }

import { createEffect, untrack } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";

import { useSnackbar } from "@revolt/ui/components/design/Snackbar";

import { useClient } from ".";
import type { E2EEBridge } from "./e2ee";

/**
 * Tells the user, through the app's snackbar, that a delete for everyone
 * that was waiting to be sent again ended without reaching the other
 * person (`retractNotices`: refused on a resend, or given up after 30
 * days). Notices that arrive together share one toast; each is dismissed
 * once shown, so it is never shown twice.
 *
 * Its own worker for the same reason as `E2EEDeviceToastWorker`: the client
 * context sits outside the snackbar provider.
 */
export function E2EERetractNoticeWorker() {
  const { t } = useLingui();
  const client = useClient();
  const snackbar = useSnackbar();

  createEffect(() => {
    const e2ee = client()?.e2ee as E2EEBridge | undefined;
    const notices = e2ee?.retractNotices;
    if (!e2ee || !notices) return;
    const keys = [...notices.keys()];
    if (!keys.length) return;
    untrack(() => {
      snackbar.show({
        message: t`Some of these messages can no longer be deleted for everyone.`,
        messageLine: 2,
        closeable: true,
      });
      for (const key of keys) e2ee.dismissRetractNotice(key);
    });
  });

  return null;
}

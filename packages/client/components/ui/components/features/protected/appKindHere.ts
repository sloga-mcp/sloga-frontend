import { type AppKind, appKind } from "@revolt/client/protectedServerNotice";
import { isNativeShell } from "@revolt/common/lib/appOrigin";

/** The kind of app this page runs in. The Linux app is told apart by itself. */
export function appKindHere(): AppKind {
  return appKind({
    inApp: isNativeShell() || "slogaShell" in window,
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
  });
}

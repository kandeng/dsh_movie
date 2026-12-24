/**
 * Bot conversation language publisher (Phase-10 step 1).
 *
 * The top-bar language picker only ever reached the client i18n catalogs; the
 * DSH-bot had no idea which language the user chose. This composable closes
 * that seam: whenever the picker locale (a concrete Locale; the legacy
 * "Follow system" mode no longer exists) or the active room changes, it
 * publishes the locale over Leg C `room/locale.put`, which the
 * gateway persists in the room session memory and the conversation controller
 * turns into an OUTPUT LANGUAGE prompt directive. The bot therefore answers in
 * the picker's language no matter which language the user types in.
 *
 * Fire-and-forget by design: a failed publish must never break the studio.
 * A lost publish (gateway restarting, transient blip) would otherwise pin the
 * room to the OLD bot language until the next picker/room change, so failures
 * retry with backoff and a tab wake-up re-publishes; a newer push supersedes
 * any in-flight retry chain.
 */

import { onScopeDispose, watch, type Ref } from "vue";
import { RpcClient } from "@dsh-movie/sdk";
import { locale } from "@dsh-movie/i18n/vue";
import { sdkConfig } from "@/config";
import { useAuthStore } from "@/stores/auth";

/** Backoff schedule (ms) for retrying a failed locale publish. */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

/**
 * Publish the effective UI locale as the active room's bot language.
 * @param roomId - the active room (empty string skips the publish).
 */
export function useBotLocale(roomId: Ref<string>): void {
  const auth = useAuthStore();
  const rpc = new RpcClient(sdkConfig, { getToken: () => auth.session?.accessToken ?? null });

  let retryTimers: number[] = [];
  let current = "";
  const clearRetries = (): void => {
    for (const timer of retryTimers) window.clearTimeout(timer);
    retryTimers = [];
  };

  const push = (): void => {
    const id = roomId.value;
    if (id === "") return;
    const value = `${id} ${locale.value}`;
    current = value;
    clearRetries();
    const attempt = (retriesLeft: number): void => {
      rpc.call("room/locale.put", { roomId: id, locale: locale.value })
        .then(() => undefined)
        .catch(() => {
          if (current !== value) return; // superseded by a newer push
          const delay = RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - retriesLeft];
          if (delay === undefined) return;
          retryTimers.push(window.setTimeout((): void => attempt(retriesLeft - 1), delay));
        });
    };
    attempt(RETRY_DELAYS_MS.length);
  };

  // Immediate on scope creation so a page reload re-publishes the stored picker
  // value, and again on every room switch / locale change. The session watch
  // covers the mount race: a restored login lands after setup, and a publish
  // attempted with a null token would otherwise never be retried. The visibility
  // watch re-publishes when the tab wakes after an outage outlasted the backoff.
  const stopRoom = watch(roomId, push, { immediate: true });
  const stopLocale = watch(locale, push);
  const stopSession = watch(() => auth.session?.accessToken, push);
  const onVisibility = (): void => {
    if (document.visibilityState === "visible") push();
  };
  document.addEventListener("visibilitychange", onVisibility);
  onScopeDispose(() => {
    stopRoom();
    stopLocale();
    stopSession();
    clearRetries();
    document.removeEventListener("visibilitychange", onVisibility);
  });
}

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
 * Fire-and-forget by design: a failed publish must never break the studio, and
 * the next locale/room change retries it.
 */

import { onScopeDispose, watch, type Ref } from "vue";
import { RpcClient } from "@dsh-movie/sdk";
import { locale } from "@dsh-movie/i18n/vue";
import { sdkConfig } from "@/config";
import { useAuthStore } from "@/stores/auth";

/**
 * Publish the effective UI locale as the active room's bot language.
 * @param roomId - the active room (empty string skips the publish).
 */
export function useBotLocale(roomId: Ref<string>): void {
  const auth = useAuthStore();
  const rpc = new RpcClient(sdkConfig, { getToken: () => auth.session?.accessToken ?? null });

  const push = (): void => {
    const id = roomId.value;
    if (id === "") return;
    void rpc.call("room/locale.put", { roomId: id, locale: locale.value }).catch(() => undefined);
  };

  // Immediate on scope creation so a page reload re-publishes the stored picker
  // value, and again on every room switch / locale change. The session watch
  // covers the mount race: a restored login lands after setup, and a publish
  // attempted with a null token would otherwise never be retried.
  const stopRoom = watch(roomId, push, { immediate: true });
  const stopLocale = watch(locale, push);
  const stopSession = watch(() => auth.session?.accessToken, push);
  onScopeDispose(() => {
    stopRoom();
    stopLocale();
    stopSession();
  });
}

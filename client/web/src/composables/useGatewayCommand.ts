/**
 * Direct slash-command control plane (browser -> gateway).
 *
 * The browser NEVER executes slash logic. When the composer line starts with
 * `/`, the web posts the raw line to the gateway over Leg C `room/command`; the
 * gateway (the single executor for both the web and Matrix ingresses) parses and
 * runs it and returns the authoritative reply body, so the UI can render it
 * immediately even before the bot has joined the room. `cmdId` is a
 * client-generated idempotency key: the gateway records it and skips
 * re-executing the same command when the persisted command line later arrives
 * over the Matrix ingress.
 *
 * `room/bot-state` is the out-of-band readiness probe that drives the pre-join
 * banner ("bot not joined yet - the status below is live from the gateway").
 *
 * Auth mirrors {@link useBotLocale}: the caller's Matrix access token is
 * attached as the Leg C principal (`Authorization: Bearer`).
 */

import { RpcClient } from "@dsh-movie/sdk";
import { sdkConfig } from "@/config";
import { useAuthStore } from "@/stores/auth";

/**
 * Typed wrappers over the two control-plane methods.
 * @returns `postCommand` (invoke a slash line) and `getBotState` (readiness probe).
 */
export function useGatewayCommand() {
  const auth = useAuthStore();
  const rpc = new RpcClient(sdkConfig, { getToken: () => auth.session?.accessToken ?? null });

  /**
   * Invoke a slash command over the control plane.
   * @param roomId - the active Matrix room.
   * @param body - the raw composer line (e.g. `/status`).
   * @param cmdId - client-generated idempotency key (persisted onto the command line).
   */
  function postCommand(roomId: string, body: string, cmdId: string) {
    return rpc.call("room/command", { roomId, body, cmdId });
  }

  /**
   * Read the bot's transport readiness for one room (drives the pre-join banner).
   * @param roomId - the active Matrix room.
   */
  function getBotState(roomId: string) {
    return rpc.call("room/bot-state", { roomId });
  }

  /**
   * Read the bot's transient turn status for one room (`received` / `thinking` /
   * `idle`). Drives the ephemeral status bubble that appears after the user sends
   * and vanishes when the real reply lands. Out-of-band only: it is never a
   * Matrix event, so nothing is persisted in the homeserver.
   * @param roomId - the active Matrix room.
   */
  function getAgentState(roomId: string) {
    return rpc.call("room/agent-state", { roomId });
  }

  return { postCommand, getBotState, getAgentState };
}

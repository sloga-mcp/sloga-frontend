/**
 * The staff one click's requests for a signed-in client (staff-owner plan
 * C5): the seats GET through the typed client, which knows that route, and
 * the grant PUT raw (`staffGrantPut`), which it does not.
 */
import type { Client } from "stoat.js";

import CONFIGURATION from "@revolt/common/lib/env";

import { type StaffApi, staffGrantPut } from "./protectedStaffGrant";

export function staffApiOf(client: Client): StaffApi {
  return {
    get: (path) => client.api.get(path as never) as Promise<unknown>,
    put: staffGrantPut({
      fetch: (url, init) => fetch(url, init),
      apiBase: CONFIGURATION.DEFAULT_API_URL,
      headers: () => {
        const [header, token] = client.authenticationHeader;
        return { [header]: token, "Content-Type": "application/json" };
      },
    }),
  };
}

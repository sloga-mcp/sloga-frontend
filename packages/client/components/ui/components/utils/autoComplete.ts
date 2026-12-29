import { Accessor, createMemo } from "solid-js";
import {
  Channel,
  Client,
  Message,
  Server,
  ServerMember,
  ServerRole,
  User,
} from "stoat.js";
import type { ApplicationCommandData } from "stoat.js";

export interface AutoCompleteSearchSpace {
  users?: User[];
  members?: ServerMember[];
  channels?: Channel[];
  roles?: ServerRole[];
  /** Whether @everyone and @online are offered after an '@'. */
  everyone?: boolean;
  /** Slash commands invocable in the current channel ('/' picker facet). */
  commands?: ApplicationCommandData[];
}

function generateSearchSpaceFrom(
  object: Client | Server | Channel | Message,
  client: Client,
): AutoCompleteSearchSpace {
  if (object instanceof Message) {
    if (object.channel) return generateSearchSpaceFrom(object.channel, client);
  } else if (object instanceof Channel) {
    if (object.server)
      return {
        ...generateSearchSpaceFrom(object.server, client),
        // The server refuses a message with either without the permission, and
        // cannot see them in a protected channel
        everyone:
          object.havePermission("MentionEveryone") &&
          !client.isProtectedChannel(object.id),
      };
    if (object.type === "Group" || object.type === "DirectMessage") {
      return {
        users: object.recipients,
      };
    }
  } else if (object instanceof Server) {
    return {
      members: client.serverMembers.filter(
        (member) => member.id.server === object.id,
      ),
      channels: object.channels,
      roles: [...object.roles.values()],
    };
  }

  return {};
}

export function useSearchSpace(
  object: Accessor<Client | Server | Channel | Message>,
  client: Accessor<Client>,
): Accessor<AutoCompleteSearchSpace> {
  const memoised = createMemo(() =>
    generateSearchSpaceFrom(object(), client()),
  );

  return memoised;
}

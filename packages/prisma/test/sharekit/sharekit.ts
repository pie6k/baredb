import { fromPrisma } from "@clientdb/prisma";
import { definePermissions, type RowRef } from "@clientdb/server";
import { datamodel } from "./generated/clientdb";

/** ShareKit's clientdb schema: everything comes from schema.prisma except what never syncs. */
export const sharekitSchema = fromPrisma(datamodel, {
  // Better Auth sessions/accounts/verifications and the email queue stay server-only.
  exclude: ["Session", "Account", "Verification", "OutboundEmail"],
  omit: { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"], UploadFile: ["multipartUploadId"] },
  owned: ["UploadFile.upload"],
  load: { User: "eager:critical", Team: "eager:critical", TeamMember: "eager:critical" },
});

export type SharekitSchema = typeof sharekitSchema;

export const sharekitPermissions = definePermissions(sharekitSchema, { viewer: "user" }, ({ viewer, and, or, named }) => {
  const memberOf = (t: RowRef<SharekitSchema, "team">) => named("team.member", t.members.some((m) => m.userId.is(viewer.id)));
  const adminOf = (t: RowRef<SharekitSchema, "team">) =>
    named("team.admin", t.members.some((m) => and(m.userId.is(viewer.id), or(m.role.is("OWNER"), m.role.is("ADMIN")))));
  return {
    user: { read: (u) => or(u.id.is(viewer.id), u.teamMemberships.some((m) => memberOf(m.team))), update: { when: (u) => u.id.is(viewer.id), fields: ["name", "image"] } },
    team: { read: (t) => memberOf(t), update: { when: (t) => adminOf(t), fields: ["name", "brandColor", "logoObjectKey"] } },
    teamSlugRedirect: { read: (r) => memberOf(r.team) },
    teamMember: {
      read: (m) => memberOf(m.team),
      update: { when: (m) => adminOf(m.team), fields: ["role"] },
      delete: { when: (m) => or(adminOf(m.team), m.userId.is(viewer.id)) },
    },
    teamInvite: { read: (i) => adminOf(i.team), update: { when: (i) => adminOf(i.team), fields: ["revokedAt"] } },
    uploadLink: {
      read: (l) => memberOf(l.team),
      create: { when: (l) => memberOf(l.team) },
      update: { when: (l) => memberOf(l.team) },
      delete: { when: (l) => adminOf(l.team) },
    },
    uploadLinkSubscriber: {
      read: (s) => memberOf(s.link.team),
      create: { when: (s) => and(s.member.userId.is(viewer.id), memberOf(s.link.team)) },
      delete: { when: (s) => s.member.userId.is(viewer.id) },
    },
    upload: { read: (u) => memberOf(u.team), update: { when: (u) => memberOf(u.team), fields: ["deletedAt"] } },
    uploadFile: { read: (f) => f.upload.canRead() },
    notificationSettings: { read: (s) => s.userId.is(viewer.id), update: { when: (s) => s.userId.is(viewer.id), fields: ["submissionEmailCadence"] } },
    notification: { read: (n) => n.userId.is(viewer.id), delete: { when: (n) => n.userId.is(viewer.id) } },
  };
});

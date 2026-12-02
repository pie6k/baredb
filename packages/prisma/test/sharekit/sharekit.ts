import { fromPrisma } from "@clientdb/prisma";
import { createRules, definePermissions } from "@clientdb/server";
import { prismaModels } from "./generated/clientdb";

/** ShareKit's clientdb schema: everything comes from schema.prisma except what never syncs. */
export const sharekitSchema = fromPrisma(prismaModels, {
  // Better Auth sessions/accounts/verifications and the email queue stay server-only.
  exclude: ["Session", "Account", "Verification", "OutboundEmail"],
  omit: { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"], UploadFile: ["multipartUploadId"] },
  notSecret: { Team: ["logoObjectKey"], UploadFile: ["objectKey"] }, // storage keys, not secrets
  owned: ["UploadFile.upload"],
  load: { User: "eager:critical", Team: "eager:critical", TeamMember: "eager:critical" },
});

export type SharekitSchema = typeof sharekitSchema;

export const { $, rules } = createRules(sharekitSchema, { viewer: "user" });

const isMember = rules.fn("team", (team) => team.members.some((m) => m.userId.is($.viewer.id)), { name: "team.member" });
const isAdmin = rules.fn("team", (team) => team.members.some((m) => $.and(m.userId.is($.viewer.id), m.role.in(["OWNER", "ADMIN"]))), { name: "team.admin" });

export const sharekitPermissions = definePermissions([
  rules("user", {
    read: (u) => $.or(u.id.is($.viewer.id), u.teamMemberships.some((m) => isMember(m.team))),
    update: { when: (u) => u.id.is($.viewer.id), fields: ["name", "image"] },
  }),
  rules("team", { read: (t) => isMember(t), update: { when: (t) => isAdmin(t), fields: ["name", "brandColor", "logoObjectKey"] } }),
  rules("teamSlugRedirect", { read: (r) => isMember(r.team) }),
  rules("teamMember", {
    read: (m) => isMember(m.team),
    update: { when: (m) => isAdmin(m.team), fields: ["role"] },
    delete: { when: (m) => $.anyOf({ admin: isAdmin(m.team), self: m.userId.is($.viewer.id) }) },
  }),
  rules("teamInvite", { read: (i) => isAdmin(i.team), update: { when: (i) => isAdmin(i.team), fields: ["revokedAt"] } }),
  rules("uploadLink", {
    read: (l) => isMember(l.team),
    create: { when: (l) => isMember(l.team) },
    update: { when: (l) => isMember(l.team) },
    delete: { when: (l) => isAdmin(l.team) },
  }),
  rules("uploadLinkSubscriber", {
    read: (s) => isMember(s.link.team),
    create: { when: (s) => $.and(s.member.userId.is($.viewer.id), isMember(s.link.team)) },
    delete: { when: (s) => s.member.userId.is($.viewer.id) },
  }),
  rules("upload", { read: (u) => isMember(u.team), update: { when: (u) => isMember(u.team), fields: ["deletedAt"] } }),
  rules("uploadFile", { read: (f) => f.upload.canRead() }),
  rules("notificationSettings", { read: (s) => s.userId.is($.viewer.id), update: { when: (s) => s.userId.is($.viewer.id), fields: ["submissionEmailCadence"] } }),
  rules("notification", { read: (n) => n.userId.is($.viewer.id), delete: { when: (n) => n.userId.is($.viewer.id) } }),
]);

import { fromPrisma } from "@clientdb/prisma";
import { defineModelRules, definePermissions, defineRule } from "@clientdb/server";
import { prismaModels } from "./generated/clientdb";

/** ShareKit's clientdb schema: everything comes from schema.prisma except what never syncs. */
export const sharekitSchema = fromPrisma(prismaModels, {
  // Better Auth sessions/accounts/verifications and the email queue stay server-only.
  exclude: ["Session", "Account", "Verification", "OutboundEmail"],
  omit: { TeamInvite: ["tokenHash"], Upload: ["uploadTokenHash", "ipHash"], UploadFile: ["multipartUploadId"] },
  notSecret: { Team: ["logoObjectKey"], UploadFile: ["objectKey"] }, // storage keys, not secrets
  // Notifications aren't listed, so they stay lazy: they load per user or team when read.
  models: {
    User: { load: "eager" },
    Team: { load: "eager" },
    TeamMember: { load: "eager" },
    TeamSlugRedirect: { load: "eager" },
    TeamInvite: { load: "eager" },
    UploadLink: { load: "eager" },
    UploadLinkSubscriber: { load: "eager" },
    Upload: { load: "eager", restricted: ["uploaderEmail"] }, // team admins only
    UploadFile: { load: "eager", relations: { upload: { owned: true } } },
    NotificationSettings: { load: "eager" },
  },
});

export type SharekitSchema = typeof sharekitSchema;

const isMember = defineRule(sharekitSchema, "team", (team, $) => team.members.some((m) => m.userId.is($.viewer.id)), { name: "team.member" });
const isAdmin = defineRule(sharekitSchema, "team", (team, $) => team.members.some((m) => $.and(m.userId.is($.viewer.id), m.role.in(["OWNER", "ADMIN"]))), { name: "team.admin" });

export const sharekitPermissions = definePermissions(sharekitSchema, [
  defineModelRules(sharekitSchema, "user", {
    read: (u, $) => $.or(u.id.is($.viewer.id), u.teamMemberships.some((m) => isMember(m.team))),
    update: { when: (u, $) => u.id.is($.viewer.id), fields: ["name", "image"] },
  }),
  defineModelRules(sharekitSchema, "team", { read: (t) => isMember(t), update: { when: (t) => isAdmin(t), fields: ["name", "brandColor", "logoObjectKey"] } }),
  defineModelRules(sharekitSchema, "teamSlugRedirect", { read: (r) => isMember(r.team) }),
  defineModelRules(sharekitSchema, "teamMember", {
    read: (m) => isMember(m.team),
    update: { when: (m) => isAdmin(m.team), fields: ["role"] },
    delete: { when: (m, $) => $.anyOf({ admin: isAdmin(m.team), self: m.userId.is($.viewer.id) }) },
  }),
  defineModelRules(sharekitSchema, "teamInvite", { read: (i) => isAdmin(i.team), update: { when: (i) => isAdmin(i.team), fields: ["revokedAt"] } }),
  defineModelRules(sharekitSchema, "uploadLink", {
    read: (l) => isMember(l.team),
    create: { when: (l) => isMember(l.team) },
    update: { when: (l) => isMember(l.team), fields: ["title", "instructions", "requireEmail", "requireName", "expiresAt", "disabledAt", "sendsReceipt"] },
    delete: { when: (l) => isAdmin(l.team) },
  }),
  defineModelRules(sharekitSchema, "uploadLinkSubscriber", {
    read: (s) => isMember(s.link.team),
    create: { when: (s, $) => $.and(s.member.userId.is($.viewer.id), isMember(s.link.team)) },
    delete: { when: (s, $) => s.member.userId.is($.viewer.id) },
  }),
  defineModelRules(sharekitSchema, "upload", {
    read: { when: (u) => isMember(u.team), fields: { uploaderEmail: (u) => isAdmin(u.team) } },
    update: { when: (u) => isMember(u.team), fields: ["deletedAt"] } }),
  defineModelRules(sharekitSchema, "uploadFile", { read: (f) => f.upload.canRead() }),
  defineModelRules(sharekitSchema, "notificationSettings", { read: (s, $) => s.userId.is($.viewer.id), update: { when: (s, $) => s.userId.is($.viewer.id), fields: ["submissionEmailCadence"] } }),
  defineModelRules(sharekitSchema, "notification", { read: (n, $) => n.userId.is($.viewer.id), delete: { when: (n, $) => n.userId.is($.viewer.id) } }),
]);

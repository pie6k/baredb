import { createSchema, model, t } from "@clientdb/schema";

const user = model({ name: t.string() }, { load: "eager" });
const team = model({ name: t.string() }, { load: "eager" });
const membership = model(
  {
    team: t.belongsTo("team", { inverse: "memberships" }),
    user: t.belongsTo("user", { inverse: "memberships" }),
    role: t.enum(["member", "admin"]).default("member"),
  },
  { load: "eager" },
);
const tag = model({ team: t.belongsTo("team", { inverse: "tags" }), name: t.string() });
const channel = model({ team: t.belongsTo("team", { inverse: "channels" }), name: t.string() });
const channelLink = model({
  channel: t.belongsTo("channel", { inverse: "links", onDelete: "cascade" }),
  team: t.belongsTo("team", { inverse: "channelLinks" }),
});
const message = model({
  channel: t.belongsTo("channel", { inverse: "messages", onDelete: "cascade" }),
  author: t.belongsTo("user", { inverse: "messages" }),
  body: t.string(),
});
const request = model({ team: t.belongsTo("team", { inverse: "requests" }), title: t.string() });
const share = model({
  request: t.belongsTo("request", { inverse: "shares", onDelete: "cascade" }),
  user: t.belongsTo("user", { inverse: "shares" }),
  team: t.belongsTo("team", { inverse: "shares" }),
});

export const schema = createSchema({ user, team, membership, tag, channel, channelLink, message, request, share });
export type Schema = typeof schema;

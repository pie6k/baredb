import { defineModelRules, definePermissions } from "@clientdb/server";
import { currentProjectClaim } from "../claims";
import { schema } from "../schema";
import { isMember, projectRules } from "./project";

const userRules = defineModelRules(schema, "user", {
  read: (user, $) => {
    return $.anyOf({
      self: user.id.is($.viewer.id),
      teammate: user.memberships.some((membership) => {
        return isMember(membership.project);
      }),
    });
  },
});

const memberRules = defineModelRules(schema, "member", {
  read: (member) => {
    return isMember(member.project);
  },
});

const todoRules = defineModelRules(schema, "todo", {
  read: (todo, $) => {
    return $.anyOf({ member: isMember(todo.project), currentProject: todo.projectId.is($.claim(currentProjectClaim)) });
  },
  create: {
    when: (todo) => {
      return isMember(todo.project);
    },
    enforce: ($) => ({ authorId: $.viewer.id }),
  },
  update: {
    when: (todo) => {
      return isMember(todo.project);
    },
    fields: ["title", "done"],
  },
});

export const permissions = definePermissions(schema, [userRules, projectRules, memberRules, todoRules]);

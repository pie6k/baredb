"use server";
import { prisma } from "@/lib/prisma";

export async function addTodo(projectId: string, authorId: string, title: string) {
  await prisma.todo.create({ data: { projectId, authorId, title } });
}

export async function completeTodos(todoIds: string[]) {
  await prisma.todo.updateMany({ where: { id: { in: todoIds } }, data: { done: true } });
}

export async function inviteTeammate(projectId: string, email: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  await prisma.member.create({ data: { projectId, userId: user.id } });
}

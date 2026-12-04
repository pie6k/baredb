"use client";

import { ChevronDownIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import styled from "styled-components";
import { theme } from "../../ui/theme";
import { Container, Section, SectionHeader } from "./primitives";

const QUESTIONS: { question: string; answer: ReactNode }[] = [
  {
    question: "Can I directly update data in my database?",
    answer: (
      <>
        Yes. Your tables stay normal Postgres tables. clientdb installs small Postgres triggers that record which rows
        changed, in the same transaction, so a write from a SQL console, a script, another service or your own server
        code reaches devices on its own, with no extra code.{" "}
        <Link href="/docs/server/postgres#writes-from-your-server">Writes from your server</Link>
      </>
    ),
  },
  {
    question: "Can a device ever see data it shouldn't, even for a moment?",
    answer: (
      <>
        No. The server never sends a row to someone whose permissions don&rsquo;t allow it. When access is removed, the
        device gets only the ids of the rows to delete, never their content. This is checked by automated tests that
        compare every step against your rules.
      </>
    ),
  },
  {
    question: "What if someone loses access while they're offline?",
    answer: (
      <>
        When they reconnect, their device removes the rows they can no longer see. Any changes they made to those rows
        while offline are refused, removed from the screen, and reported to your app so you can tell them.
      </>
    ),
  },
  {
    question: "What happens when two people edit the same thing?",
    answer: (
      <>
        Edits to different fields never conflict. If both change the same field, the change saved last wins, and every
        device ends up showing the same value. <Link href="/docs/server/conflicts">Conflicts</Link>
      </>
    ),
  },
  {
    question: "What if a user has too much data to load up front?",
    answer: (
      <>
        Only models marked eager load up front. The others, like comments or an audit log, load per parent (a
        todo&rsquo;s comments, an author&rsquo;s comments), or all at once, the first time they&rsquo;re needed, and
        stay up to date after that. Server queries search rows that aren&rsquo;t on the device, and eviction caps how
        many stay in memory. <Link href="/docs/client/queries#lazy-models-load-when-read">Lazy loading</Link>
      </>
    ),
  },
  {
    question: "Can I still run logic only on my server?",
    answer: (
      <>
        Yes. Your existing routes and server actions keep working for things like aggregates, emails or payments, and
        their writes reach devices through the triggers. <code>db.$action</code> calls one and waits until its changes
        are on the device, optionally showing the outcome at once. Logic that must run with a device&rsquo;s own
        change, such as a history entry or a check across rows, goes in <code>beforeCommit</code>, in the same
        transaction.{" "}
        <Link href="/docs/client/mutations#server-logic-with-action">Server logic</Link>
      </>
    ),
  },
  {
    question: "How do I change my schema later?",
    answer: (
      <>
        Change your Prisma schema and migrate as usual. When the new release starts serving, the engine brings its
        triggers up to date on its own. Open tabs keep working through a deploy that only adds models, and offer a
        reload when a model they use changed, so nobody writes against an outdated schema.{" "}
        <Link href="/docs/server/migrations">Migrations</Link>
      </>
    ),
  },
  {
    question: "Can I hide one column, like an email or a password hash?",
    answer: (
      <>
        Yes. Columns listed in <code>omit</code> never leave your server. A column marked restricted reaches only the
        users its own read rule allows; everyone else gets the row without it.{" "}
        <Link href="/docs/guides/permission-recipes#fields-only-some-users-may-see">Restricted fields</Link>
      </>
    ),
  },
  {
    question: "Do I need WebSockets, or a separate server?",
    answer: (
      <>
        No. A single Next.js route handler syncs over plain HTTP, and works on Vercel with Neon. When you want instant
        updates, add the WebSocket server; both use the same data.{" "}
        <Link href="/docs/transports/http">HTTP and Next.js</Link>
      </>
    ),
  },
  {
    question: "Will my coding agent get it right?",
    answer: (
      <>
        That&rsquo;s the goal. There&rsquo;s one small client API and one set of permission rules instead of dozens of endpoints,
        everything is typed against your schema, and the docs ship as <Link href="/llms.txt">llms.txt</Link>.
      </>
    ),
  },
];

export function Faq() {
  return (
    <Section aria-labelledby="faq-title" id="faq">
      <Container>
        <SectionHeader id="faq-title" eyebrow="Questions" title="Frequently asked questions" />
        <List>
          {QUESTIONS.map(({ question, answer }) => (
            <Item key={question}>
              <Question>
                {question}
                <ChevronDownIcon aria-hidden />
              </Question>
              <Answer>{answer}</Answer>
            </Item>
          ))}
        </List>
      </Container>
    </Section>
  );
}

const List = styled.div`
  ${theme.flex.column}
  max-width: ${theme.size(200)};
  margin-inline: auto;
  border-top: 1px solid ${theme.color.border};
`;

const Item = styled.details`
  border-bottom: 1px solid ${theme.color.border};

  &[open] summary svg {
    transform: rotate(180deg);
  }
`;

const Question = styled.summary`
  ${theme.flex.alignCenter.justifyBetween.gap("related")}
  padding: ${theme.size(5)} ${theme.size(1)};
  ${theme.type.bodyLarge.medium}
  cursor: pointer;
  list-style: none;
  ${theme.state.focusRing}

  &::-webkit-details-marker {
    display: none;
  }
  svg {
    flex-shrink: 0;
    width: ${theme.size(5)};
    height: ${theme.size(5)};
    ${theme.color.textSecondary.asColor}
    ${theme.motion.transition("transform")}
  }
`;

const Answer = styled.div`
  padding: 0 ${theme.size(1)} ${theme.size(5)};
  ${theme.type.body.secondary.pretty}

  code {
    font-family: ${theme.font.mono};
    font-size: 0.9em;
    ${theme.color.text.asColor}
  }
  a {
    ${theme.color.brand.asColor}
    ${theme.state.underlineOnHover}
  }
`;

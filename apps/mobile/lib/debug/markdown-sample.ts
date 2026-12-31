/** Every construct chat markdown can draw, for `/markdown-sample`. Synthetic text only. */
export const MARKDOWN_SAMPLE = `# Heading 1
## Heading 2
### Heading 3
#### Heading 4
##### Heading 5
###### Heading 6

A paragraph with **bold**, *italic*, ***bold italic***, ~~strike~~, <u>underline</u>, ==highlight==, \`pnpm install\`, a [link](https://kortix.com), H<sub>2</sub>O, x<sup>2</sup> and a footnote[^1]. Press <kbd>Cmd</kbd> + <kbd>K</kbd> to search.

A second paragraph that is long enough to wrap over several lines, so the line height and the space between two paragraphs can be judged against each other.

Use \`pnpm install\` to install dependencies, then \`~/workspace/apps/mobile\` holds the app.

## Lists

- React
- Next.js, with a line long enough to wrap onto a second line under the text
  - App router
  - \`middleware.ts\`
    - Edge runtime
- PostgreSQL

1. Plan the work
2. Build it
   1. Write the code
   2. Test the code
3. Ship it

- [x] Design interface
- [x] Build components
- [ ] Test application
- [ ] Deploy

## Quote

> Good design is as little design as possible.
>
> > A quote inside a quote.

> [!NOTE]
> A callout with **bold** text.

## Code

\`\`\`typescript
interface Session {
  id: string;
  status: "running" | "completed" | "failed";
  createdAt: Date;
}

export const label = (session: Session) => \`\${session.id}: \${session.status}\`;
\`\`\`

\`\`\`bash
pnpm install && pnpm dev
\`\`\`

## Table

| Syntax | Output |
| --- | --- |
| \`**Bold**\` | **Bold** |
| \`*Italic*\` | *Italic* |
| \`~~Strike~~\` | ~~Strike~~ |
| \`<u>Underline</u>\` | <u>Underline</u> |

| Name | Role | Region | Seats | Price | Renewal |
| --- | --- | --- | ---: | ---: | --- |
| Alpha | Admin | Frankfurt | 12 | $240 | March |
| Beta | Member | Dublin | 4 | $80 | April |

## Math

Inline $E = mc^2$ in a sentence, then a block:

$$
\\int_0^1 x^2 \\, dx = \\frac{1}{3}
$$

## Diagram

\`\`\`mermaid
flowchart TD
  A[Start] --> B{Is it ready?}
  B -->|Yes| C[Ship it]
  B -->|No| D[Fix it]
  D --> B
\`\`\`

<details>
<summary>More details</summary>

Hidden text with **bold** and a list:

- One
- Two

</details>

---

[^1]: The footnote text.
`;

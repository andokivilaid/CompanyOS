import {
  CodeBlockIcon,
  FlowArrowIcon,
  ImageIcon,
  ListBulletsIcon,
  ListChecksIcon,
  ListNumbersIcon,
  MinusIcon,
  QuotesIcon,
  TableIcon,
  TextHOneIcon,
  TextHThreeIcon,
  TextHTwoIcon,
  type Icon,
} from '@phosphor-icons/react';
import type { ChainedCommands } from '@tiptap/core';

/** A block the toolbar and the slash menu insert. */
export type DocBlock = {
  id: string;
  icon: Icon;
  /** Its name in the toolbar: a key in the `artifacts.docPage` catalog. */
  toolLabel: string;
  /** Its name in the slash menu: a key in the `artifacts` catalog. */
  slashLabel: string;
  /** Words that also find it in the slash menu, beside its label. */
  aliases: string;
  /** The editor shortcut, as keys: `mod`, `alt`, `shift` or a character. */
  keys?: string[];
  /** The node whose toolbar button shows pressed while the caret is in it. */
  node?: string;
  /** A heading's level: the toolbar toggles the heading (`run`), the slash menu sets it. */
  level?: 1 | 2 | 3;
  /** The command that inserts it. Media has none: its host opens a file picker. */
  run?: (chain: ChainedCommands) => ChainedCommands;
};

const MERMAID_STARTER = 'flowchart LR\n  A[Start] --> B[Finish]';

/**
 * Every block, in groups and in order: headings, lists, media, then the rest.
 * Shortcuts are the editor's own (StarterKit, TaskList).
 */
export const DOC_BLOCKS: DocBlock[][] = [
  [
    { id: 'h1', icon: TextHOneIcon, toolLabel: 'styleH1', slashLabel: 'heading1', aliases: 'h1 title', keys: ['mod', 'alt', '1'], node: 'heading', level: 1, run: (c) => c.toggleHeading({ level: 1 }) },
    { id: 'h2', icon: TextHTwoIcon, toolLabel: 'styleH2', slashLabel: 'heading2', aliases: 'h2 subtitle', keys: ['mod', 'alt', '2'], node: 'heading', level: 2, run: (c) => c.toggleHeading({ level: 2 }) },
    { id: 'h3', icon: TextHThreeIcon, toolLabel: 'styleH3', slashLabel: 'heading3', aliases: 'h3', keys: ['mod', 'alt', '3'], node: 'heading', level: 3, run: (c) => c.toggleHeading({ level: 3 }) },
  ],
  [
    { id: 'ul', icon: ListBulletsIcon, toolLabel: 'styleBullets', slashLabel: 'bulletList', aliases: 'ul bullet unordered', keys: ['mod', 'shift', '8'], node: 'bulletList', run: (c) => c.toggleBulletList() },
    { id: 'ol', icon: ListNumbersIcon, toolLabel: 'styleNumbers', slashLabel: 'numberedList', aliases: 'ol ordered number', keys: ['mod', 'shift', '7'], node: 'orderedList', run: (c) => c.toggleOrderedList() },
    { id: 'todo', icon: ListChecksIcon, toolLabel: 'checklist', slashLabel: 'taskList', aliases: 'todo checkbox checklist', keys: ['mod', 'shift', '9'], node: 'taskList', run: (c) => c.toggleTaskList() },
  ],
  [
    { id: 'media', icon: ImageIcon, toolLabel: 'insertImage', slashLabel: 'insertMedia', aliases: 'image video picture photo upload' },
    { id: 'table', icon: TableIcon, toolLabel: 'insertTable', slashLabel: 'table', aliases: 'grid', node: 'table', run: (c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true }) },
  ],
  [
    { id: 'code', icon: CodeBlockIcon, toolLabel: 'blockCode', slashLabel: 'codeBlock', aliases: 'pre snippet', keys: ['mod', 'alt', 'C'], node: 'codeBlock', run: (c) => c.toggleCodeBlock() },
    {
      id: 'diagram',
      icon: FlowArrowIcon,
      toolLabel: 'blockDiagram',
      slashLabel: 'diagram',
      aliases: 'mermaid chart flowchart',
      run: (c) => c.insertContent({ type: 'codeBlock', attrs: { language: 'mermaid' }, content: [{ type: 'text', text: MERMAID_STARTER }] }),
    },
    { id: 'quote', icon: QuotesIcon, toolLabel: 'blockQuote', slashLabel: 'quote', aliases: 'blockquote citation', keys: ['mod', 'shift', 'B'], node: 'blockquote', run: (c) => c.toggleBlockquote() },
    { id: 'hr', icon: MinusIcon, toolLabel: 'blockDivider', slashLabel: 'divider', aliases: 'hr rule separator line', run: (c) => c.setHorizontalRule() },
  ],
];

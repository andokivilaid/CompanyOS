import { describe, expect, test } from 'bun:test';

import { genuiPostProblem } from './post-genui';

const block = (code: string, tag = 'openui') => `\`\`\`${tag}\n${code}\n\`\`\``;
const LINE = 'Pro fits best: unlimited projects for 20 USD more a month.';
const COMPARE = [
  'root = Compare([basic, pro], ["Price", "Projects"], "Pro")',
  'basic = CompareItem("Basic", ["10 USD/month", "3"])',
  'pro = CompareItem("Pro", ["30 USD/month", "Unlimited"], ["SSO included"])',
].join('\n');

describe('genuiPostProblem', () => {
  test('an outcome line with a block that renders as written can be posted', () => {
    expect(genuiPostProblem(`${LINE}\n\n${block(COMPARE)}`)).toBeNull();
    expect(genuiPostProblem(`${LINE}\n\n${block(COMPARE, 'openui-lang')}\n\nWant me to switch the plan?`)).toBeNull();
  });

  test('text with no block is not looked at, also when it names the language', () => {
    expect(genuiPostProblem('The report is ready: 3 of 4 checks pass.')).toBeNull();
    expect(genuiPostProblem('OpenUI renders charts in the chat.\n\n```ts\nconst a = 1;\n```')).toBeNull();
  });

  test('a block needs the outcome in words first: previews and older clients read only that', () => {
    expect(genuiPostProblem(block(COMPARE))).toContain('one line that says the outcome');
  });

  test('a block that would lose a part is refused, with what to fix', () => {
    expect(genuiPostProblem(`${LINE}\n\n${block('root = Dashboard("Sales")')}`)).toContain('Dashboard');
    expect(genuiPostProblem(`${LINE}\n\n${block('root = Stack([a, b])\na = Badge("New", "good")')}`)).toContain('b is used but never defined');
    expect(genuiPostProblem(`${LINE}\n\n\`\`\`openui\n${COMPARE}`)).toContain('is not closed');
    expect(genuiPostProblem(`${LINE}\n\n${block(COMPARE)}\n\nAnd:\n\n${block('root = Dashboard("Sales")')}`)).toContain('openui block 2');
  });

  test('a block inside a list or a quote is refused: it would be drawn and never checked', () => {
    expect(genuiPostProblem(`${LINE}\n\n- \`\`\`openui\n  root = Badge("New")\n  \`\`\``)).toContain('top level');
    expect(genuiPostProblem(`${LINE}\n\n> \`\`\`openui\n> root = Badge("New")\n> \`\`\``)).toContain('top level');
  });
});

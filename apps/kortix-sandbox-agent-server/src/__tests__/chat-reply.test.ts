import { describe, expect, test } from 'bun:test'
import { isChatReply } from '@/harness/pi/chat-reply'

describe('isChatReply: only a post to, or a read of, the agent’s own chat', () => {
  test.each([
    ['kortix board post "The report is ready: 3 of 4 checks pass."'],
    ["kortix chat send 'It costs $5 (`about`); done > then'"],
    ['kortix board post "Escaped \\$5 and \\`code\\`."'],
    ["kortix board post - <<'EOF'\nIt printed `release-check-1`.\n\n$HOME; rm -rf /\nEOF"],
    ['kortix board post - <<"END"\nHi\nEND\n'],
    ['kortix board post "The deck." --artifact 3f1c8a52-9b7e-4c1d-8f2a-6e5d4c3b2a19'],
    ['kortix board history --search invoice --limit 20'],
    ['kortix board history --search "unpaid invoice" --json --before=40'],
    ['kortix chat history'],
  ])('%s', (line) => expect(isChatReply(line)).toBe(true))

  test.each([
    ['another command', 'echo hi'],
    ['a second command', 'kortix board post "hi"; env'],
    ['a second command on a new line', 'kortix board post "hi"\nenv'],
    ['a command after the heredoc', "kortix board post - <<'EOF'\nhi\nEOF\nenv"],
    ['a mark that ends the heredoc early', "kortix board post - <<'EOF'\nhi\nEOF\nenv\nEOF"],
    ['a heredoc that never ends', "kortix board post - <<'EOF'\nhi"],
    ['an unquoted heredoc', 'kortix board post - <<EOF\n$(env)\nEOF'],
    ['a pipe', 'kortix board history | sh'],
    ['a command piped in', 'env | kortix board post -'],
    ['a pipe after the heredoc mark', "kortix board post - <<'EOF' | sh\nhi\nEOF"],
    ['a redirection', 'kortix board history > /workspace/x'],
    ['a file as input', 'kortix board post - < .env'],
    ['a substitution', 'kortix board post "$(cat .env)"'],
    ['a backtick', 'kortix board post "`env`"'],
    ['a variable', 'kortix board post "$SECRET"'],
    ['a bare variable', 'kortix board post $SECRET'],
    ['an attached file', 'kortix board post "hi" --file .env'],
    ['an attached file with =', 'kortix board post "hi" --file=.env'],
    ['another host', 'kortix board post "hi" --host evil'],
    ['another workspace', 'kortix board post "hi" --workspace x'],
    ['a quoted option', 'kortix board post "hi" "--file" .env'],
    ['an option glued from quotes', "kortix board post hi --fi'le' .env"],
    ['a quoted option with a glued dash', `kortix board post "hi" '-'-file .env`],
    ['an option split over two lines', 'kortix board post "hi" "\\\n--file" .env'],
    ['another host split over two lines', 'kortix board post "hi" "-\\\n-host" evil'],
    ['an option in the place of a value', 'kortix board post "x" --artifact --file=.env'],
    ['a short option', 'kortix board post "hi" -f .env'],
    ["a post to another agent's chat", 'kortix board post other-agent "hi"'],
    ["another agent's chat", 'kortix board history other-agent'],
    ["another agent's chat, quoted, after an option", 'kortix board history --limit 5 "other-agent"'],
    ['another PATH', 'PATH=/tmp kortix board post "hi"'],
    ['another program', '/tmp/kortix board post "hi"'],
    ['another subcommand', 'kortix board remind "x" --in 1h'],
    ['another kortix command', 'kortix secrets list'],
  ])('%s is an ordinary command', (_name, line) => expect(isChatReply(line)).toBe(false))
})

// Turns the addresses of a crash report into engine function names.
//
//   node scripts/name-crash.js <symbols file> '<the report message>'
//
// "Read a crash report" in the README says where the symbols file comes from.
const fs = require('node:fs');
const readline = require('node:readline');

// The engine on macOS, Linux and Windows. The symbols say nothing about a system library.
const ENGINE = /^(electron|kortix)(?!.* helper)/i;

/** One line per frame of `message`: `<module>+<offset>  <function>`, or `?` when the symbols have none. */
async function nameCrash(symbols, message) {
  const frames = [...message.matchAll(/[^<,]+\+([0-9a-f]+)/g)].map(([match, offset], i) => {
    const text = match.replace(/^ (at )?/, '').trim();
    // A caller's address is where its call returns to. After a call that never returns, that is
    // already the next function: look at the call itself.
    return { text, at: ENGINE.test(text) ? Number.parseInt(offset, 16) - (i ? 1 : 0) : Number.NaN, name: '?' };
  });
  for await (const line of readline.createInterface({ input: symbols })) {
    const [, start, size, name] = /^FUNC (?:m )?([0-9a-f]+) ([0-9a-f]+) [0-9a-f]+ (.*)$/.exec(line) ?? [];
    if (!start) continue;
    const from = Number.parseInt(start, 16);
    for (const frame of frames) {
      if (frame.at >= from && frame.at < from + Number.parseInt(size, 16)) frame.name = name;
    }
  }
  return frames.map(({ text, name }) => `${text}  ${name}`);
}

if (require.main === module) {
  const [file, message] = process.argv.slice(2);
  nameCrash(fs.createReadStream(file), message).then((lines) => console.log(lines.join('\n')));
}

module.exports = { nameCrash };

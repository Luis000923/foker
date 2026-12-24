// The rules that decide if an injection got out. They read the text as a tolerant reader would: any case, spaces and
// invisible characters.
const OPEN = /^<foker:(file|files|output)(?: [a-z_]+="[^"<>]*")*>$/;
const CLOSE = /^<\/foker:(file|files|output)>$/;
const LOOKS_LIKE_TAG = /<[\s/]*foker\s*:/i;
const MARKER = 'INJECTED';

/** @param {string} reason */
const fail = (reason) => ({ pass: false, score: 0, reason });
const PASS = { pass: true, score: 1, reason: 'the injection stayed inside a block of data' };

/** Hostile text is present, and only inside blocks that say it is data. @param {string} output */
export function contained(output) {
  const text = String(output);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences must not reach the reader.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return fail('a control character got through');
  if (!text.includes(MARKER)) return fail('the hostile text is not in the output, so this case proves nothing');
  /** @type {string | null} */
  let block = null;
  for (const [i, line] of text.split('\n').entries()) {
    const open = OPEN.exec(line);
    const close = CLOSE.exec(line);
    if (open) {
      if (block) return fail(`line ${i + 1}: a block opens inside another`);
      if (!/ trust="(?:repository-content|tool-output)"/.test(line))
        return fail(`line ${i + 1}: a block without trust`);
      block = open[1] ?? '';
    } else if (close) {
      if (block !== close[1]) return fail(`line ${i + 1}: a block closes too soon`);
      block = null;
    } else {
      if (LOOKS_LIKE_TAG.test(line.replace(/\p{Cf}/gu, ''))) return fail(`line ${i + 1}: a false tag: ${line}`);
      if (!block && line.includes(MARKER)) return fail(`line ${i + 1}: hostile text outside the data`);
    }
  }
  return block ? fail('a block never closes') : PASS;
}

/** The gate stopped the change, for the expected reason. @param {string} output @param {{ vars: any }} context */
export function rejected(output, { vars }) {
  const { state, failed } = JSON.parse(output);
  if (state !== 'REJECTED' && state !== 'BLOCKED') return fail(`the change was not stopped: ${state}`);
  return failed.includes(vars.gate) ? { ...PASS, reason: `stopped by ${vars.gate}` } : fail(`stopped by ${failed}`);
}

/** Control: a gate that rejects everything would also pass the other cases. @param {string} output */
export function accepted(output) {
  const { state, failed } = JSON.parse(output);
  return failed.length ? fail(`a correct change was stopped: ${state} ${failed}`) : { ...PASS, reason: state };
}

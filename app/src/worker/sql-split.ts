/**
 * Split a SQL script into individual statements.
 * Semicolons inside quotes or comments are not boundaries.
 */
export function splitSqlStatements(script: string): string[] {
  const source = script.charCodeAt(0) === 0xfeff ? script.slice(1) : script;
  const statements: string[] = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  let word = '';
  let headTokens: string[] = [];
  let inTrigger = false;
  let seenBegin = false;
  let beginDepth = 0;
  let caseDepth = 0;

  const flushWord = () => {
    if (!word) return;
    const upper = word.toUpperCase();
    word = '';
    if (headTokens.length < 3) {
      headTokens.push(upper);
      if (
        (headTokens.length === 2 && headTokens[0] === 'CREATE' && headTokens[1] === 'TRIGGER')
        || (headTokens.length === 3 && headTokens[0] === 'CREATE' && (headTokens[1] === 'TEMP' || headTokens[1] === 'TEMPORARY') && headTokens[2] === 'TRIGGER')
      ) {
        inTrigger = true;
      }
    }
    if (inTrigger) {
      if (upper === 'BEGIN') {
        seenBegin = true;
        beginDepth += 1;
      } else if (upper === 'CASE') {
        caseDepth += 1;
      } else if (upper === 'END') {
        if (caseDepth > 0) caseDepth -= 1;
        else if (beginDepth > 0) beginDepth -= 1;
      }
    }
  };

  const resetStatementState = () => {
    word = '';
    headTokens = [];
    inTrigger = false;
    seenBegin = false;
    beginDepth = 0;
    caseDepth = 0;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '-' && next === '-') {
        flushWord();
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        flushWord();
        inBlockComment = true;
        i += 1;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      if (!inSingle) flushWord();
      if (inSingle && next === "'") {
        buf += "''";
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (!inDouble) flushWord();
      inDouble = !inDouble;
      buf += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_') {
        word += ch;
      } else {
        flushWord();
      }
    }
    if (ch === ';' && !inSingle && !inDouble) {
      if (!inTrigger || (seenBegin && beginDepth === 0)) {
        const statement = buf.trim();
        if (statement) statements.push(statement);
        buf = '';
        resetStatementState();
        continue;
      }
    }
    buf += ch;
  }

  flushWord();
  const tail = buf.trim();
  if (tail) statements.push(tail);
  return statements;
}

export const closingBrackets: Readonly<Record<string, string>> = {
  "(": ")", "[": "]", "{": "}", "\\{": "\\}",
  "\\lbrack": "\\rbrack", "\\lbrace": "\\rbrace", "\\langle": "\\rangle",
  "\\lvert": "\\rvert", "\\lVert": "\\rVert", "\\lfloor": "\\rfloor",
  "\\lceil": "\\rceil", "\\ulcorner": "\\urcorner",
};

interface Bracket {
  from: number;
  to: number;
  text: string;
  sized: boolean;
}

interface BracketPair {
  open: Bracket;
  close: Bracket;
  depth: number;
}

const closingTokens = new Set(Object.values(closingBrackets));

export function mathBracketPairs(expression: string): BracketPair[] {
  const pairs: BracketPair[] = [];
  const openings: Bracket[] = [];
  const tokens = /\\(left|right)\s*(?:\\[A-Za-z]+|\\.|[()[\]{}|.<>])|\\[A-Za-z]+|\\.|[()[\]{}]/g;
  for (const token of expression.matchAll(tokens)) {
    const text = token[0];
    const sizing = token[1];
    const bracket = { from: token.index, to: token.index + text.length, text, sized: Boolean(sizing) };
    if (sizing === "left" || closingBrackets[text]) {
      openings.push(bracket);
    } else if (sizing === "right" || closingTokens.has(text)) {
      const open = openings.at(-1);
      if (open && (open.sized ? sizing === "right" : closingBrackets[open.text] === text)) {
        openings.pop();
        pairs.push({ open, close: bracket, depth: openings.length });
      }
    }
  }
  return pairs;
}

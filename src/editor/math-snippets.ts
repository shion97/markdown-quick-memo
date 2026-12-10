const greek = "alpha beta gamma Gamma delta Delta epsilon varepsilon zeta eta theta vartheta Theta iota kappa lambda Lambda mu nu xi Xi omicron pi Pi rho varrho sigma Sigma tau upsilon Upsilon phi varphi Phi chi psi Psi omega Omega".split(" ");
const symbols = "parallel perp partial nabla hbar ell infty oplus ominus otimes oslash square star dagger vee wedge subseteq subset supseteq supset emptyset exists nexists forall implies impliedby iff setminus neg lor land bigcup bigcap cdot times simeq approx".split(" ");
const operators = "exp log ln det sum prod int sin cos tan arcsin arccos arctan csc sec cot".split(" ");
const accents = "dot ddot hat bar tilde vec underline overline mathbf mathcal mathrm mathbb".split(" ");
const greekPattern = greek.join("|");
const commandNames = new Set([...greek, ...symbols, ...operators]);
const spacedCommands = [...commandNames, "to", "leq", "geq", "neq", "dots", "quad", "pm", "mp", "mapsto"];
// LaTeX control words share prefixes, so a longer command can still be in progress.
const longerCommands = ("approxcolon approxcoloncolon approxeq cdotp cdots cosec cosh cotg coth dotsb dotsc dotsi " +
  "dotsm dotso dotsx expandafter geqq geqslant intercal intop leqq leqslant lnapprox lneq lneqq lnot lnsim multimap " +
  "negmedspace negthickspace negthinspace pink pitchfork pmb sect sinh subseteqq subsetneq subsetneqq supseteqq " +
  "supsetneq supsetneqq tanh thetasym top veebar").split(" ");

export const matrixNames = new Set("pmatrix cases align gather bmatrix Bmatrix vmatrix Vmatrix array matrix aligned".split(" "));

const manual = {
  "@a": "\\alpha", "@b": "\\beta", "@g": "\\gamma", "@G": "\\Gamma", "@d": "\\delta",
  "@D": "\\Delta", "@e": "\\epsilon", ":e": "\\varepsilon", "@z": "\\zeta",
  "@t": "\\theta", "@T": "\\Theta", ":t": "\\vartheta", "@i": "\\iota", "@k": "\\kappa",
  "@l": "\\lambda", "@L": "\\Lambda", "@s": "\\sigma", "@S": "\\Sigma", "@u": "\\upsilon",
  "@U": "\\Upsilon", "@o": "\\omega", "@O": "\\Omega", ome: "\\omega", Ome: "\\Omega",
  sr: "^{2}", cb: "^{3}", rd: "^{$0}$1", _: "_{$0}$1", sts: "_\\text{$0}$1",
  sq: "\\sqrt{$0}$1", "//": "\\frac{$0}{$1}$2", ee: "e^{$0}$1", invs: "^{-1}",
  conj: "^{*}", Re: "\\mathrm{Re}", Im: "\\mathrm{Im}", trace: "\\mathrm{Tr}",
  pmod: "\\pmod{$0{n}}$1", xnn: "x_{n}", xii: "x_{i}", xjj: "x_{j}", xp1: "x_{n+1}",
  ynn: "y_{n}", yii: "y_{i}", yjj: "y_{j}", ooo: "\\infty",
  "\\sum": "\\sum_{$0{i}=$1{1}}^{$2{N}} $3", "\\prod": "\\prod_{$0{i}=$1{1}}^{$2{N}} $3",
  lim: "\\lim_{$0{n} \\to $1{\\infty}} $2",
  "+-": "\\pm", "-+": "\\mp", "...": "\\dots", nabl: "\\nabla", xx: "\\times", "**": "\\cdot",
  para: "\\parallel", deg: "\\degree", "===": "\\equiv", "!=": "\\neq", ">=": "\\geq",
  "<=": "\\leq", ">>": "\\gg", "<<": "\\ll", simm: "\\sim", "sim=": "\\simeq", prop: "\\propto",
  "<->": "\\leftrightarrow ", "->": "\\to", "!>": "\\mapsto", "=>": "\\implies", "=<": "\\impliedby",
  and: "\\cap", orr: "\\cup", inn: "\\in", notin: "\\not\\in", "\\\\": "\\setminus",
  "sub=": "\\subseteq", "sup=": "\\supseteq", eset: "\\emptyset", set: "\\{ $0 \\}$1",
  LL: "\\mathcal{L}", HH: "\\mathcal{H}", CC: "\\mathbb{C}", RR: "\\mathbb{R}",
  ZZ: "\\mathbb{Z}", NN: "\\mathbb{N}", QQ: "\\mathbb{Q}",
  rm: "\\mathrm{$0}$1", bf: "\\mathbf{$0}$1", cal: "\\mathcal{$0}$1",
  hat: "\\hat{$0}$1", bar: "\\bar{$0}$1", dot: "\\dot{$0}$1", ddot: "\\ddot{$0}$1",
  tilde: "\\tilde{$0}$1", und: "\\underline{$0}$1", vec: "\\vec{$0}$1",
  par: "\\frac{\\partial $0{y}}{\\partial $1{x}} $2",
  parn: "\\frac{\\partial^{$0{n}} $1{y}}{\\partial $2{x}^{$0{n}}} $3",
  ddt: "\\frac{d}{dt} ", "\\int": "\\int $0 \\, d$1{x} $2",
  dint: "\\int_{$0{0}}^{$1{1}} $2 \\, d$3{x} $4",
  oinf: "\\int_{0}^{\\infty} $0 \\, d$1{x} $2",
  infi: "\\int_{-\\infty}^{\\infty} $0 \\, d$1{x} $2",
  dag: "^{\\dagger}", "o+": "\\oplus ", ox: "\\otimes ", bra: "\\bra{$0} $1",
  ket: "\\ket{$0} $1", brk: "\\braket{ $0 | $1 } $2", outer: "\\ket{$0{\\psi}} \\bra{$0{\\psi}} $1",
  avg: "\\langle $0 \\rangle $1", norm: "\\lvert $0 \\rvert $1", Norm: "\\lVert $0 \\rVert $1",
  ceil: "\\lceil $0 \\rceil $1", floor: "\\lfloor $0 \\rfloor $1", mod: "|$0|$1",
  "lr(": "\\left( $0 \\right) $1", "lr{": "\\left\\{ $0 \\right\\} $1",
  "lr[": "\\left[ $0 \\right] $1", "lr|": "\\left| $0 \\right| $1", lra: "\\left< $0 \\right> $1",
  ...Object.fromEntries([...commandNames, "oint", "iint", "iiint"].map(name => [name, "\\" + name])),
  ...Object.fromEntries(["arccsc", "arcsec", "arccot"].map(name => [name, "\\operatorname{" + name + "}$0"])),
};

const automatic = {
  text: "\\text{$0}$1", '"': "\\text{$0}$1",
  kbt: "k_{B}T", msun: "M_{\\odot}", pu: "\\pu{$0}$1", cee: "\\ce{$0}$1",
  he4: "{}^{4}_{2}He ", he3: "{}^{3}_{2}He ", iso: "{}^{$0{4}}_{$1{2}}$2{He}$3",
  tayl: "$0{f}($1{x} + $2{h}) = $0{f}($1{x}) + $0{f}'($1{x})$2{h} + $0{f}''($1{x}) \\frac{$2{h}^{2}}{2!} + \\dots$3",
};

export const visualSnippets: Readonly<Record<string, string>> = {
  U: "\\underbrace{$VISUAL}_{$0}$1", O: "\\overbrace{$VISUAL}^{$0}$1",
  B: "\\underset{$0}{$VISUAL}$1", C: "\\cancel{$VISUAL}",
  K: "\\cancelto{$0}{$VISUAL}$1", S: "\\sqrt{$VISUAL}",
};

export const snippetFieldPattern = /\$(VISUAL|\d+)(?:\{([^{}]*)\})?/g;

interface Snippet {
  length: number;
  template: string;
}

type Rule = [pattern: RegExp, replacement: (...captures: string[]) => string, example: string, note: string];

const autoRules: Rule[] = [
  [new RegExp("(\\\\(?:" + greekPattern + ")|(?<![\\\\A-Za-z])[A-Za-z])(?:,\\.|\\.,)$"),
    variable => variable.startsWith("\\") ? "\\boldsymbol{" + variable + "}" : "\\mathbf{" + variable + "}",
    "x,.", "変数やギリシャ文字の後に ,. または .,"],
  [new RegExp("(\\\\(?:" + spacedCommands.join("|") + "))([A-Za-z])$"), (command, suffix) =>
    [...spacedCommands, ...longerCommands].some(name => name.startsWith(command.slice(1) + suffix))
      ? "" : command + " " + suffix, "\\alphax", "一部の LaTeX コマンドに英字が続くときの空白補完"],
];

const manualRules: Rule[] = [
  [/(?<!\\)(?:\\)?([xy])([inj])\2$/, (variable, index) => variable + "_{" + index + "}",
    "\\xii", "x または y の後に ii・nn・jj。先頭の \\ は省略可"],
  [/(?<![\\\w])(\d)rt$/, degree => "\\sqrt[" + degree + "]{$0}$1", "3rt", "1 桁の数 + rt で n 乗根"],
  [/(?<![\\\w])par(\d)$/, degree => "\\frac{\\partial^{" + degree + "} $0{y}}{\\partial $1{x}^{" + degree + "}} $2",
    "par2", "par + 1 桁の数で高階偏微分"],
  [/(?<![\\\w])pa([A-Za-z])([A-Za-z])$/, (numerator, denominator) => "\\frac{\\partial " + numerator + "}{\\partial " + denominator + "} ",
    "payx", "pa + 英字 2 文字で偏微分"],
  [/(\\)?([A-Za-z]+)(\d+)$/, (slash, variable, digits) => slash && !greek.includes(variable)
    ? slash + variable + " " + digits : (slash ?? "") + variable + "_{" + digits + "}", "x34", "英字の後に数字で添字"],
  [new RegExp("((?:\\\\(?:" + accents.join("|") + ")\\{){0,2}(?:\\\\(?:" + greekPattern + ")|[A-Za-z])\\}{0,2})(?:_\\{(\\d+)\\})?(\\d+)$"),
    (variable, previous, digits) => variable + "_{" + (previous ?? "") + digits + "}",
    "x_{3}4", "ギリシャ文字、アクセント付きの変数、既存の添字にも対応"],
  [new RegExp("(?<![\\\\A-Za-z])(\\\\(?:" + greekPattern + ") |[A-Za-z])(ddot|hat|bar|dot|tilde|und|vec)$"),
    (variable, accent) => "\\" + (accent === "und" ? "underline" : accent) + "{" + variable.trimEnd() + "}",
    "xhat", "変数の後に ddot・hat・bar・dot・tilde・und・vec"],
  [new RegExp("(\\\\(?:" + [...greek, ...symbols].join("|") + ")) (sr|cb|rd)$"),
    (command, power) => command + (power === "rd" ? "^{$0}$1" : power === "sr" ? "^{2}" : "^{3}"),
    "\\alpha sr", "ギリシャ文字や記号の後に空白 + sr・cb・rd"],
  [/(n?)e\\xi sts$/, negative => "\\" + negative + "exists", "e\\xi sts", "先頭に n を付けると \\nexists"],
];

function matchRules(before: string, rules: Rule[]): Snippet | undefined {
  for (const [pattern, replacement] of rules) {
    const match = pattern.exec(before);
    if (!match) continue;
    const template = replacement(...match.slice(1));
    if (template) return { length: match[0].length, template };
  }
}

function environment(name: string, display: boolean, unnamed = false): string {
  const separator = display ? "\n" : unnamed ? " " : "";
  const columns = name === "array" ? "{$0{c}}" : "";
  return "\\begin{" + name + "}" + columns + separator + (unnamed || columns ? "$1" : "$0") +
    separator + "\\end{" + name + "}";
}

const manualEntries = Object.entries(manual).sort(([left], [right]) => right.length - left.length);
const automaticEntries = Object.entries(automatic);
const environmentTriggers = ["beg", "pmat", "bmat", "Bmat", "vmat", "Vmat", "matrix", "cases", "align", "array"];
const identityTriggers = Array.from("123456789", size => "iden" + size);
const environmentAbbreviations = new Set([...environmentTriggers, ...identityTriggers]);

export function matchSnippet(before: string, display: boolean, auto: boolean): Snippet | undefined {
  const environmentMatch = !auto && /(?<![\\\w])[A-Za-z][A-Za-z\d]*$/.exec(before);
  if (environmentMatch && environmentAbbreviations.has(environmentMatch[0])) {
    const trigger = environmentMatch[0];
    let template: string;
    if (trigger.startsWith("iden")) {
      const size = Number(trigger.at(-1));
      const rows = Array.from({ length: size }, (_, row) =>
        Array.from({ length: size }, (_, column) => row === column ? "1" : "0").join(" & "),
      );
      template = "\\begin{pmatrix}" + (display ? "\n" : "") + rows.join(display ? " \\\\\n" : " \\\\ ") +
        (display ? "\n" : "") + "\\end{pmatrix}";
    } else {
      const name = trigger.endsWith("mat") ? trigger + "rix" : trigger === "align" ? "aligned" : trigger;
      template = trigger === "beg" ? environment("$0", display, true) : environment(name, display);
    }
    return { length: trigger.length, template };
  }

  const rule = matchRules(before, auto ? autoRules : manualRules);
  const entry = (auto ? automaticEntries : manualEntries).find(([trigger]) => {
    if (!before.endsWith(trigger)) return false;
    const prefix = before.slice(0, -trigger.length);
    if (/(?:^|[^\\])\\[A-Za-z]*$/.test(prefix)) return false;
    const wholeWord = ["and", "ox", "set", "ee"].includes(trigger);
    return !wholeWord || !/\w$/.test(prefix);
  });
  if (entry && (!rule || entry[0].length >= rule.length)) return { length: entry[0].length, template: entry[1] };
  return rule;
}

export interface MathSnippetReference {
  trigger: string;
  expansion: string;
  key: "Tab" | "自動" | "選択中";
  note?: string;
}

function formatTemplate(template: string): string {
  return template.replace(snippetFieldPattern, (_match, field: string, initial?: string) =>
    field === "VISUAL" ? "選択範囲" : initial ?? "",
  ).trim();
}

export function mathSnippetReference(): MathSnippetReference[] {
  const entries = (definitions: [string, string][], key: MathSnippetReference["key"]): MathSnippetReference[] =>
    definitions.map(([trigger, template]) => ({ trigger, expansion: formatTemplate(template), key }));
  const rules = (definitions: Rule[], key: MathSnippetReference["key"]): MathSnippetReference[] =>
    definitions.map(rule => ({
      trigger: rule[2], expansion: formatTemplate(matchRules(rule[2], [rule])!.template), key, note: rule[3],
    }));
  return [
    { trigger: "mk", expansion: "$…$  インライン数式", key: "Tab", note: "本文" },
    { trigger: "dm", expansion: "$$…$$  独立数式", key: "Tab", note: "行末" },
    ...entries(Object.entries(manual), "Tab"),
    ...environmentTriggers.map(trigger => ({
      trigger, expansion: formatTemplate(matchSnippet(trigger, true, false)!.template), key: "Tab" as const,
    })),
    ...identityTriggers.map(trigger => {
      const size = trigger.at(-1);
      return { trigger, expansion: `${size} × ${size} の単位行列（\\begin{pmatrix}）`, key: "Tab" as const };
    }),
    ...entries(automaticEntries, "自動"),
    ...rules(manualRules, "Tab"),
    ...rules(autoRules, "自動"),
    ...entries(Object.entries(visualSnippets), "選択中"),
  ];
}

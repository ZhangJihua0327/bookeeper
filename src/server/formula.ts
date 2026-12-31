/**
 * 可配置公式引擎。
 *
 * 支持：
 *  - 四则运算 + - * / %、乘方省略写法（12*2）
 *  - 括号、比较运算 < > <= >= == !=、逻辑 && || !
 *  - 变量：表格的列名（日期、车型、客户名称、方量、备注）+ 单价
 *  - 函数：单价()、算式()、round()、max()、min()、abs()、if()
 *
 * 设计上不使用 eval / new Function，防止公式被用来执行任意代码。
 */

import type { FormulaValue, FormulaValues, PriceLookup } from "../shared/types.js";

export class FormulaError extends Error {
  readonly position: number;

  constructor(message: string, position = -1) {
    super(message);
    this.name = "FormulaError";
    this.position = position;
  }
}

const OPERATORS = ["&&", "||", "==", "!=", "<=", ">=", "+", "-", "*", "/", "%", "<", ">", "(", ")", ",", "!", "?"] as const;

const PRECEDENCE: Partial<Record<Operator, number>> = {
  "||": 1,
  "&&": 2,
  "==": 3,
  "!=": 3,
  "<": 4,
  ">": 4,
  "<=": 4,
  ">=": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6,
};

type Operator = (typeof OPERATORS)[number];
type UnaryOperator = "+" | "-" | "!";

type Token = (
  | { type: "number"; value: number }
  | { type: "string" | "ident" | "end"; value: string }
  | { type: "op"; value: Operator }
) & { pos: number };

type Expression =
  | { type: "number"; value: number }
  | { type: "string"; value: string }
  | { type: "variable"; name: string; pos: number }
  | { type: "call"; name: string; args: Expression[]; pos: number }
  | { type: "unary"; op: UnaryOperator; argument: Expression }
  | { type: "binary"; op: Operator; left: Expression; right: Expression };

interface FormulaContext {
  values: FormulaValues;
  missingPrices: Set<string>;
  price(customer?: FormulaValue, model?: FormulaValue): number;
}

const FULL_WIDTH = [
  ["（", "("],
  ["）", ")"],
  ["，", ","],
  ["×", "*"],
  ["✕", "*"],
  ["✖", "*"],
  ["＊", "*"],
  ["÷", "/"],
  ["／", "/"],
  ["＋", "+"],
  ["－", "-"],
  ["—", "-"],
  ["！", "!"],
  ["≤", "<="],
  ["≥", ">="],
];

function normalize(source: unknown) {
  let text = String(source ?? "");
  for (const [from, to] of FULL_WIDTH) {
    text = text.split(from).join(to);
  }
  return text;
}

export function tokenize(source: unknown) {
  const text = normalize(source);
  const tokens: Token[] = [];
  let index = 0;

  while (index < text.length) {
    const char = text[index];

    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(text[index + 1] || ""))) {
      const match = /^\d*\.?\d+/.exec(text.slice(index));
      if (!match) throw new FormulaError(`数字格式错误：${text.slice(index, index + 8)}`, index);
      tokens.push({ type: "number", value: Number(match[0]), pos: index });
      index += match[0].length;
      continue;
    }

    if (char === '"' || char === "'" || char === "“") {
      const close = char === "“" ? "”" : char;
      const end = text.indexOf(close, index + 1);
      if (end < 0) throw new FormulaError("字符串缺少结束引号", index);
      tokens.push({ type: "string", value: text.slice(index + 1, end), pos: index });
      index = end + 1;
      continue;
    }

    const ident = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(text.slice(index));
    if (ident) {
      tokens.push({ type: "ident", value: ident[0], pos: index });
      index += ident[0].length;
      continue;
    }

    const operator = OPERATORS.find((candidate) => text.startsWith(candidate, index));
    if (!operator) {
      throw new FormulaError(`无法识别的字符“${char}”`, index);
    }
    tokens.push({ type: "op", value: operator, pos: index });
    index += operator.length;
  }

  tokens.push({ type: "end", value: "", pos: text.length });
  return tokens;
}

class Parser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  peek() {
    return this.tokens[this.index];
  }

  next() {
    return this.tokens[this.index++];
  }

  isOp(value: Operator) {
    const token = this.peek();
    return token.type === "op" && token.value === value;
  }

  expectOp(value: Operator) {
    const token = this.next();
    if (token.type !== "op" || token.value !== value) {
      throw new FormulaError(`缺少“${value}”`, token.pos);
    }
  }

  parse() {
    const node = this.parseExpression(0);
    if (this.peek().type !== "end") {
      const token = this.peek();
      throw new FormulaError(`多余的内容“${token.value}”`, token.pos);
    }
    return node;
  }

  parseExpression(minPrecedence: number): Expression {
    let left = this.parseUnary();

    for (;;) {
      const token = this.peek();
      if (token.type !== "op") break;
      const precedence = PRECEDENCE[token.value];
      if (precedence === undefined || precedence < minPrecedence) break;
      this.next();
      const right = this.parseExpression(precedence + 1);
      left = { type: "binary", op: token.value, left, right };
    }

    return left;
  }

  parseUnary(): Expression {
    const token = this.peek();
    if (token.type === "op" && (token.value === "-" || token.value === "+" || token.value === "!")) {
      this.next();
      return { type: "unary", op: token.value, argument: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  parsePrimary(): Expression {
    const token = this.next();

    if (token.type === "number") return { type: "number", value: token.value };
    if (token.type === "string") return { type: "string", value: token.value };

    if (token.type === "ident") {
      if (this.isOp("(")) {
        this.next();
        const args = [];
        if (!this.isOp(")")) {
          for (;;) {
            args.push(this.parseExpression(0));
            if (this.isOp(",")) {
              this.next();
              continue;
            }
            break;
          }
        }
        this.expectOp(")");
        return { type: "call", name: token.value, args, pos: token.pos };
      }
      return { type: "variable", name: token.value, pos: token.pos };
    }

    if (token.type === "op" && token.value === "(") {
      const inner = this.parseExpression(0);
      this.expectOp(")");
      return inner;
    }

    throw new FormulaError(`意外的“${token.value || "结尾"}”`, token.pos);
  }
}

const parseCache = new Map<string, Expression>();

export function parseFormula(source: unknown) {
  const key = String(source ?? "");
  const cached = parseCache.get(key);
  if (cached) return cached;
  const ast = new Parser(tokenize(key)).parse();
  if (parseCache.size > 200) parseCache.clear();
  parseCache.set(key, ast);
  return ast;
}

/** 和求值使用同一语法，兼容全角标点，忽略文本常量中的“单价”。 */
export function usesPrice(expression: string) {
  function readsPrice(node: Expression): boolean {
    switch (node.type) {
      case "variable": return node.name === "单价";
      case "call": return node.name === "单价" || node.name.toLowerCase() === "price" || node.args.some(readsPrice);
      case "binary": return readsPrice(node.left) || readsPrice(node.right);
      case "unary": return readsPrice(node.argument);
      default: return false;
    }
  }
  try { return readsPrice(parseFormula(expression)); }
  catch { return false; } // 旧配置即使有语法错误，仍需能打开配置页修复。
}

function toNumber(value: FormulaValue, label: string) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new FormulaError(`“${label}”不是有效数字`);
    return value;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  const text = String(value ?? "").trim();
  if (text === "") return 0;
  const number = Number(text);
  if (!Number.isFinite(number)) throw new FormulaError(`“${label}”不是数字（当前值：${text}）`);
  return number;
}

function toText(value: FormulaValue) {
  if (value === null || value === undefined) return "";
  return String(value);
}

function compare(left: FormulaValue, right: FormulaValue) {
  const leftNumber = typeof left === "number" ? left : Number(String(left ?? "").trim());
  const rightNumber = typeof right === "number" ? right : Number(String(right ?? "").trim());
  const bothNumeric = Number.isFinite(leftNumber) && Number.isFinite(rightNumber);
  if (bothNumeric) return { a: leftNumber, b: rightNumber };
  return { a: toText(left), b: toText(right) };
}

function makeContext(values: FormulaValues, priceLookup: PriceLookup): FormulaContext {
  const context: FormulaContext = {
    values,
    missingPrices: new Set(),
    price(customer, model) {
      const useCustomer = customer === undefined ? values["客户名称"] : customer;
      const useModel = model === undefined ? values["车型"] : model;
      const result = priceLookup(toText(useCustomer), toText(useModel));
      if (result.missing) {
        context.missingPrices.add(`${toText(useCustomer) || "默认"}${useModel ? `/${toText(useModel)}` : ""}`);
        return 0;
      }
      return result.price;
    },
  };
  return context;
}

export function evaluateAst(node: Expression, context: FormulaContext): FormulaValue {
  const { type } = node;
  switch (type) {
    case "number":
      return node.value;

    case "string":
      return node.value;

    case "variable": {
      if (!(node.name in context.values)) {
        const available = Object.keys(context.values).join("、");
        throw new FormulaError(`未知的列或变量“${node.name}”，可用：${available}`, node.pos);
      }
      const value = context.values[node.name];
      return value === null || value === undefined ? "" : value;
    }

    case "unary": {
      const value = evaluateAst(node.argument, context);
      if (node.op === "!") return !value;
      const number = toNumber(value, "运算对象");
      return node.op === "-" ? -number : number;
    }

    case "binary": {
      if (node.op === "&&") {
        return Boolean(evaluateAst(node.left, context)) && Boolean(evaluateAst(node.right, context));
      }
      if (node.op === "||") {
        return Boolean(evaluateAst(node.left, context)) || Boolean(evaluateAst(node.right, context));
      }

      const left = evaluateAst(node.left, context);
      const right = evaluateAst(node.right, context);

      switch (node.op) {
        case "+": {
          if (typeof left === "string" || typeof right === "string") {
            const bothNumeric = Number.isFinite(Number(left)) && Number.isFinite(Number(right));
            if (!bothNumeric) return `${toText(left)}${toText(right)}`;
          }
          return toNumber(left, "左操作数") + toNumber(right, "右操作数");
        }
        case "-":
          return toNumber(left, "左操作数") - toNumber(right, "右操作数");
        case "*":
          return toNumber(left, "左操作数") * toNumber(right, "右操作数");
        case "/": {
          const divisor = toNumber(right, "除数");
          if (divisor === 0) throw new FormulaError("除数不能为 0");
          return toNumber(left, "被除数") / divisor;
        }
        case "%": {
          const divisor = toNumber(right, "除数");
          if (divisor === 0) throw new FormulaError("除数不能为 0");
          return toNumber(left, "被除数") % divisor;
        }
        case "<":
        case ">":
        case "<=":
        case ">=": {
          const { a, b } = compare(left, right);
          if (node.op === "<") return a < b;
          if (node.op === ">") return a > b;
          if (node.op === "<=") return a <= b;
          return a >= b;
        }
        case "==":
          return compare(left, right).a === compare(left, right).b;
        case "!=":
          return compare(left, right).a !== compare(left, right).b;
        default:
          throw new FormulaError(`不支持的运算符“${node.op}”`);
      }
    }

    case "call": {
      const fn = FUNCTIONS[node.name] || FUNCTIONS[node.name.toLowerCase()];
      if (!fn) {
        throw new FormulaError(
          `未知函数“${node.name}”，可用：${[...new Set(Object.keys(FUNCTIONS))].join("、")}`,
          node.pos,
        );
      }
      // 只计算命中的分支。另一分支缺单价或无法解析备注时不应干扰本行。
      if (fn === FUNCTIONS.if || fn === FUNCTIONS.如果) {
        const condition = node.args[0] && evaluateAst(node.args[0], context);
        const selected = node.args[condition ? 1 : 2];
        return selected ? evaluateAst(selected, context) : 0;
      }
      const args = node.args.map((argument) => evaluateAst(argument, context));
      return fn(context, args);
    }

    default:
      throw new FormulaError(`不支持的表达：${type}`);
  }
}

const FUNCTIONS: Record<string, (context: FormulaContext, args: FormulaValue[]) => FormulaValue> = {
  单价(context, args) {
    return context.price(args[0], args[1]);
  },
  price(context, args) {
    return context.price(args[0], args[1]);
  },
  算式(_context, args) {
    const result = evaluateRemarkExpression(args[0]);
    if (result.error) throw new FormulaError(result.error);
    return result.value;
  },
  calc(_context, args) {
    const result = evaluateRemarkExpression(args[0]);
    if (result.error) throw new FormulaError(result.error);
    return result.value;
  },
  round(_context, args) {
    const value = toNumber(args[0] ?? 0, "round 参数");
    const digits = Math.trunc(toNumber(args[1] ?? 0, "round 位数"));
    const factor = 10 ** Math.min(Math.max(digits, -6), 6);
    return Math.round((value + Number.EPSILON) * factor) / factor;
  },
  四舍五入(context, args) {
    return FUNCTIONS.round(context, args);
  },
  max(_context, args) {
    return Math.max(...args.map((value) => toNumber(value, "max 参数")));
  },
  最大(_context, args) {
    return FUNCTIONS.max(_context, args);
  },
  min(_context, args) {
    return Math.min(...args.map((value) => toNumber(value, "min 参数")));
  },
  最小(_context, args) {
    return FUNCTIONS.min(_context, args);
  },
  abs(_context, args) {
    return Math.abs(toNumber(args[0] ?? 0, "abs 参数"));
  },
  绝对值(_context, args) {
    return FUNCTIONS.abs(_context, args);
  },
  sum(_context, args) {
    return args.reduce<number>((total, value) => total + toNumber(value, "sum 参数"), 0);
  },
  合计(_context, args) {
    return FUNCTIONS.sum(_context, args);
  },
  if(context, args) {
    return args[0] ? args[1] : args[2] ?? 0;
  },
  如果(context, args) {
    return FUNCTIONS.if(context, args);
  },
};

export const FORMULA_VARIABLES = ["日期", "车型", "客户名称", "方量", "备注", "单价"];

// 与执行器的缺省值一致，例如 if 可省略否则值，round 可省略小数位数。
const ARG_COUNTS: Record<string, [number, number]> = {
  单价: [0, 2], price: [0, 2],
  算式: [1, 1], calc: [1, 1],
  round: [1, 2], 四舍五入: [1, 2],
  abs: [1, 1], 绝对值: [1, 1],
  if: [2, 3], 如果: [2, 3],
  max: [1, Infinity], 最大: [1, Infinity],
  min: [1, Infinity], 最小: [1, Infinity],
  sum: [1, Infinity], 合计: [1, Infinity],
};

/** 保存计价规则前检查整棵语法树，不依赖某一条试算数据走到哪个分支。 */
export function validatePricingFormula(expression: string): void {
  // 普通试算允许文本拼接，计价结果必须是数字。保留运算中的布尔转 0/1。
  function check(node: Expression, use: "result" | "operand" | "any"): void {
    switch (node.type) {
      case "number":
        if (!Number.isFinite(node.value)) throw new FormulaError("数字超出可计算范围");
        return;
      case "string":
        if (use !== "any" && (!node.value.trim() || !Number.isFinite(Number(node.value)))) {
          throw new FormulaError(`计价公式需要数字，不能直接使用文本“${node.value}”`);
        }
        return;
      case "variable":
        if (!FORMULA_VARIABLES.includes(node.name)) {
          throw new FormulaError(`未知的列或变量“${node.name}”，可用：${FORMULA_VARIABLES.join("、")}`, node.pos);
        }
        if (use !== "any" && node.name !== "方量" && node.name !== "单价") {
          throw new FormulaError(`计价公式需要数字，不能直接使用文本列“${node.name}”`, node.pos);
        }
        return;
      case "call": {
        const name = node.name.toLowerCase();
        if (!Object.hasOwn(ARG_COUNTS, name)) throw new FormulaError(`未知函数“${node.name}”`, node.pos);
        const [min, max] = ARG_COUNTS[name];
        if (node.args.length < min || node.args.length > max) {
          const count = min === max ? min : max === Infinity ? `至少 ${min}` : `${min} 到 ${max}`;
          throw new FormulaError(`${node.name} 需要 ${count} 个参数，实际传入 ${node.args.length} 个`, node.pos);
        }
        if (name === "if" || name === "如果") {
          check(node.args[0], "any");
          for (const branch of node.args.slice(1)) check(branch, use);
        } else {
          const acceptsText = ["单价", "price", "算式", "calc"].includes(name);
          for (const arg of node.args) check(arg, acceptsText ? "any" : "operand");
        }
        return;
      }
      case "unary":
        check(node.argument, node.op === "!" ? "any" : "operand");
        if (node.op !== "!") return;
        break;
      case "binary": {
        const arithmetic = ["+", "-", "*", "/", "%"].includes(node.op);
        const operand = arithmetic && !(node.op === "+" && use === "any") ? "operand" : "any";
        check(node.left, operand);
        check(node.right, operand);
        if (arithmetic) return;
        break;
      }
    }
    if (use === "result") throw new FormulaError("计价结果必须是数字，请用 if 把判断条件转换为数值");
  }
  check(parseFormula(expression), "result");
}

export const FORMULA_FUNCTIONS = [
  { name: "单价()", syntax: "单价(客户名称, 车型)", description: "按配置的单价表取价，不填参数则用当前行的客户和车型" },
  { name: "算式()", syntax: "算式(备注)", description: "把备注里的“12*2+11”这类算式求和" },
  { name: "round()", syntax: "round(数值, 小数位)", description: "四舍五入" },
  { name: "if()", syntax: "if(条件, 成立值, 否则值)", description: "条件取值" },
  { name: "max() / min()", syntax: "max(a, b, ...)", description: "取最大 / 最小值" },
  { name: "abs()", syntax: "abs(数值)", description: "取绝对值" },
  { name: "sum()", syntax: "sum(a, b, ...)", description: "求和" },
];

/**
 * 解析备注中的方量算式，如 “12*2+11” → 35，“12*2 10*2+9+3.5” → 56.5。
 * 支持按 “驾驶员：算式” 分行书写，空格视为相加。
 */
export function evaluateRemarkExpression(raw: unknown) {
  const text = String(raw ?? "").trim();
  if (!text) return { value: 0, error: "备注为空，无法计算方量" };

  let total = 0;
  let used = 0;

  for (const line of text.split(/\r?\n/)) {
    const ambiguous = () => ({ value: 0, error: `“${line.trim()}”中的方量有歧义，请分行填写或用加号（+）连接算式` });
    // 兼容“甲：8×2 + 乙：8×2”。多段未分隔的司机标记不可截掉前面的算式。
    let segment = line.trim().replace(/([+＋])\s*\p{Script=Han}+\s*[:：]/gu, "$1");
    if (!segment) continue;

    const separator = segment.search(/[:：]/);
    if (separator >= 0) {
      if (/[+＋*×÷/]/.test(segment.slice(0, separator))) return ambiguous();
      segment = segment.slice(separator + 1).trim();
      if (/[:：]/.test(segment)) return ambiguous();
    }
    if (!segment) continue;

    const normalized = segment
      .replace(/[×✕✖＊]/g, "*")
      .replace(/[÷／]/g, "/")
      .replace(/[＋]/g, "+")
      .replace(/[－—]/g, "-")
      .replace(/([0-9)）])\s+(?=[0-9(（])/g, "$1+")
      .replace(/\s+/g, "");

    let result = evaluateArithmetic(normalized);
    if (result === null) {
      // 允许算式末尾带司机名，禁止去掉汉字后把两段数字拼接成一个数。
      if (/[\d.)）]\p{Script=Han}+(?=[\d.(（])/u.test(normalized)) return ambiguous();
      const stripped = normalized.replace(/\p{Script=Han}+/gu, "");
      if (stripped && stripped !== normalized) result = evaluateArithmetic(stripped);
    }
    if (result === null) return { value: 0, error: `无法识别的方量算式“${segment}”` };
    total += result;
    used += 1;
  }

  if (!used) return { value: 0, error: "备注里没有可计算的方量算式" };
  return { value: roundNumber(total, 3), error: "" };
}

/** 只允许数字与四则运算，供 “算式()” 使用。 */
export function evaluateArithmetic(expression: unknown) {
  const text = String(expression ?? "").trim();
  if (!text) return null;
  if (!/^[0-9+\-*/%().\s]+$/.test(text)) return null;
  try {
    const ast = new Parser(tokenize(text)).parse();
    const value = evaluateAst(ast, makeContext({}, () => ({ price: 0, missing: true })));
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function roundNumber(value: number, digits = 2) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * 计算一条记录的金额。
 */
export function computeAmount(formula: string, values: FormulaValues, priceLookup: PriceLookup, decimals = 2) {
  try {
    const context = makeContext(values, priceLookup);
    const ast = parseFormula(formula);
    const raw = evaluateAst(ast, context);
    const amount = roundNumber(toNumber(raw, "金额"), decimals);
    return {
      amount,
      error: "",
      missingPrices: [...context.missingPrices],
    };
  } catch (error) {
    return {
      amount: 0,
      error: error instanceof FormulaError ? error.message : String(error),
      missingPrices: [],
    };
  }
}

/** 供前端/接口做公式校验与试算。 */
export function evaluateFormula(formula: string, values: FormulaValues, priceLookup: PriceLookup) {
  try {
    const context = makeContext(values, priceLookup);
    const ast = parseFormula(formula);
    const result = evaluateAst(ast, context);
    return {
      ok: true,
      value: typeof result === "number" ? roundNumber(result, 6) : result,
      error: "",
      missingPrices: [...context.missingPrices],
    };
  } catch (error) {
    return {
      ok: false,
      value: 0,
      error: error instanceof FormulaError ? error.message : String(error),
      missingPrices: [],
    };
  }
}

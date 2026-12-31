import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateFormula, evaluateRemarkExpression, FormulaError, FORMULA_VARIABLES, usesPrice, validatePricingFormula,
} from "../src/server/formula.js";
import { SCOPES } from "../src/server/scopes.js";
import { DEFAULT_FORMULAS } from "../src/server/seed.js";

test("识别公式中的真实单价引用，未命中分支的缺价与除零不影响当前行", () => {
  assert.equal(usesPrice('if(客户名称 == "单价", 1, 2)'), false);
  assert.equal(usesPrice("IF(方量, 1, PRICE（客户名称）)"), true);
  const lookup = () => ({ price: 0, missing: true });
  const result = evaluateFormula("如果(方量, 1, price（） / 0)", { 方量: 8 }, lookup);
  assert.equal(result.value, 1);
  assert.deepEqual(result.missingPrices, []);
});

test("两张表的默认公式可保存，校验变量与各表列名一致", () => {
  for (const scope of Object.values(SCOPES)) {
    assert.deepEqual(new Set(FORMULA_VARIABLES), new Set([...scope.fields.map(field => field.label), "单价"]));
    const defaults = DEFAULT_FORMULAS[scope.key];
    validatePricingFormula(defaults.amount_formula);
    validatePricingFormula(defaults.volume_formula);
  }
});

test("计价校验保留中英文别名、可选参数、条件取价及数值转换", () => {
  for (const expression of [
    "单价", "单价()", "单价(客户名称)", "PRICE(客户名称, 车型)",
    "四舍五入(方量×单价，2)", "ROUND(方量)", "合计(最大(0, 方量), 最小(3,绝对值(-1)))",
    "sum(MAX(方量, 1), min(0, abs(-2)), calc(备注))", "如果(车型 == '二号', 方量*单价)",
    "if(日期 >= '2030-01-02' && 车型 != '', max(25, 方量 * 3), 0)",
    '单价(if(客户名称 == "甲", "乙", 客户名称), 车型) * 方量',
    'if(客户名称 + 车型 == "甲厂一号", "12.5", 7)', '(方量 > 10) * 5 + 4',
  ]) assert.doesNotThrow(() => validatePricingFormula(expression), expression);
});

test("计价校验在条件和所有分支中检查未知变量、函数及参数数量", () => {
  assert.throws(() => validatePricingFormula("方量*单價"), /未知.*单價/);
  assert.throws(() => validatePricingFormula("if(1, 3, 错误函数(2))"), /未知函数.*错误函数/);
  assert.throws(() => validatePricingFormula("if(方量 > 0 || 不存在, 1, 2)"), /未知.*不存在/);
  assert.throws(() => validatePricingFormula("单价(客户, 车型)"), /未知.*客户/);
  for (const expression of [
    "单价(1,2,3)", "算式()", "CALC(备注,备注)", "if(方量)", "如果(1,2,3,4)",
    "round()", "四舍五入(1,2,3)", "abs(1,2)", "min()", "最大()", "合计()",
  ]) assert.throws(() => validatePricingFormula(expression), /参数/, expression);
});

test("计价结果拒绝文本和直接的布尔值，普通试算保留拼接与比较", () => {
  for (const expression of [
    "日期", "客户名称", "车型", "备注", '"文字"', '""', '客户名称 + "-" + 车型',
    "方量>0", "方量 && 单价", "!方量", "如果(方量>0, 客户名称, 2)",
    'IF(方量, 3, 如果(单价, 1, "错误"))', "if(方量, 1, 单价 > 0)", "max(1, if(方量, 2, 车型))",
  ]) assert.throws(() => validatePricingFormula(expression), /数字/, expression);
  const lookup = () => ({ price: 0, missing: true });
  assert.equal(evaluateFormula('客户名称 + "-" + 车型', { 客户名称: "甲", 车型: "一号" }, lookup).value, "甲-一号");
  assert.equal(evaluateFormula("方量 > 0", { 方量: 8 }, lookup).value, true);
  assert.throws(() => validatePricingFormula("方量 *"), FormulaError);
});

test("姓名或文字隔开的方量不能粘连，混入歧义行时整条提示改写", () => {
  for (const note of ["8×2 甲 8×2 乙", "8×2甲8×2乙", "3车8方", "甲：8×2 乙：8×2", "4\n2乙 6", "2甲.5"]) {
    const result = evaluateRemarkExpression(note);
    assert.equal(result.value, 0, note);
    assert.match(result.error, /分行.*加号/, note);
  }
});

test("分行、显式加号、司机前后缀和纯数字空格相加仍可正常计价", () => {
  for (const note of [
    "8×2 甲\n8×2 乙", "8×2甲 + 8×2乙", "甲：8×2\n乙：8×2", "甲:8×2 ＋ 乙：8×2",
    "甲师傅 8×2 + 乙师傅 8×2", "8×2 8×2", "8×2 8×2 甲师傅",
  ]) assert.deepEqual(evaluateRemarkExpression(note), { value: 32, error: "" }, note);
});

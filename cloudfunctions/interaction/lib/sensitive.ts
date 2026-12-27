/**
 * 五类涉敏规则预检（FR-11、FR-13、AC-03、D-033）
 * 覆盖：手机号、真实姓名或身份信息、住址、单位、未成年人信息。
 * 仅返回命中的类别，不返回命中原文，避免原文进入响应或日志。
 * 后续 D2 异步审核云函数可复用本模块作为规则预检第一道关卡。
 */

export type SensitiveCategory = 'phone' | 'realName' | 'address' | 'organization' | 'minor';

export const SENSITIVE_LABELS: Record<SensitiveCategory, string> = {
  phone: '手机号',
  realName: '真实姓名或身份信息',
  address: '住址',
  organization: '单位',
  minor: '未成年人信息'
};

export interface SensitiveMatch {
  category: SensitiveCategory;
  label: string;
}

const CATEGORY_ORDER: SensitiveCategory[] = ['phone', 'realName', 'address', 'organization', 'minor'];

/** 归一化：全角数字/字母转半角、合并空白与常见分隔符，仅用于检测 */
function normalize(text: string): string {
  return text
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasPhone(text: string): boolean {
  // 支持连续 11 位手机号及 3-4-4 分段写法
  return /(?:^|\D)1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?:\D|$)/.test(text);
}

function hasRealName(text: string): boolean {
  // 显式姓名声明或 18 位身份证件号码
  return /(?:我叫|姓名|本名|实名|名字|身份证(?:号)?)\s*[:：]?\s*[\u4e00-\u9fa5·]{2,4}/.test(text)
    || /(?:^|\D)\d{17}[\dXx](?:\D|$)/.test(text);
}

function hasAddress(text: string): boolean {
  // 住址声明，或「行政区划 + 道路/门牌/小区」的详细地址
  return /(?:住址|地址|家住|现住|住在|老家(?:是|在)|住处)\s*[:：]?\s*[\u4e00-\u9fa5A-Za-z0-9]{4,60}/.test(text)
    || /[\u4e00-\u9fa5]{2,8}(?:省|自治区|市|区|县|镇|乡|村|街道)[\u4e00-\u9fa5A-Za-z0-9]{2,40}(?:路|街|巷|号|栋|幢|单元|室|小区|花园|公寓|大厦)/.test(text);
}

function hasOrganization(text: string): boolean {
  // 带语境的工作/就读单位，或具名机构
  return /(?:在|就职于|任职于|供职于|工作单位|公司|学校|就读于|毕业于|实习于)\s*[:：]?\s*[\u4e00-\u9fa5A-Za-z0-9（）()·]{2,30}?(?:有限公司|股份有限公司|集团|公司|医院|学校|大学|学院|中学|小学|事务所|银行|机关|研究院|研究所|单位|部队)/.test(text)
    || /[\u4e00-\u9fa5]{2,12}(?:有限公司|股份有限公司|集团|医院|大学|学院|中学|小学|事务所|银行|研究院|研究所)/.test(text);
}

function hasMinor(text: string): boolean {
  return /未成年人|未满\s*18\s*(?:周岁|岁)?|(?:今年|才|年仅)?\s*(?:[1-9]|1[0-7])\s*(?:周岁|岁)|(?:读|上)(?:小学|初中|高中)|小学生|初中生|高中生|初一|初二|初三|高一|高二|高三|幼儿园/.test(text);
}

const DETECTORS: Record<SensitiveCategory, (text: string) => boolean> = {
  phone: hasPhone,
  realName: hasRealName,
  address: hasAddress,
  organization: hasOrganization,
  minor: hasMinor
};

/** 返回命中类别列表（顺序固定、去重、无原文） */
export function detectSensitiveCategories(raw: unknown): SensitiveMatch[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const text = normalize(raw);
  return CATEGORY_ORDER
    .filter(category => DETECTORS[category](text))
    .map(category => ({ category, label: SENSITIVE_LABELS[category] }));
}

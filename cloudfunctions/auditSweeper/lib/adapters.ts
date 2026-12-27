/**
 * 《人生一次》D2 外部能力适配器（三云函数各自内置副本，禁止跨目录引用）
 * 所有外部能力（内置混元、msgSecCheck v2、订阅消息发送、人工复核台账、触发 worker）
 * 均通过 AuditAdapters 可注入接口封装；默认实现为 CloudBase/wx-server-sdk 真实 SDK 调用，
 * 冒烟测试可注入 createMockAdapters() 在无环境绑定时验证完整状态机。
 * 严禁编造已上线凭据、自购外部 API；具体 API 形式与模板字段标注「云端联调确认具体 API」。
 */
declare function setTimeout(handler: (...args: any[]) => void, timeout?: number): any;

import { getSdk } from './common';
import { MSG_SEC_LABEL_MAP, AuditStatus, RuntimeConfigs } from './auditState';

export type SemanticVerdict = 'pass' | 'risky' | 'review';
export type MsgSecSuggest = 'pass' | 'risky' | 'review';

export interface SemanticResult {
  verdict: SemanticVerdict;
  category?: 'illegal' | 'ethics' | 'risky';
  hitCategories: string[];
}

export interface MsgSecCheckResult {
  suggest: MsgSecSuggest;
  hitCategories: string[];
}

export interface SubscribeInput {
  openid: string;
  templateId: string;
  status: AuditStatus;
  categoryLabels?: string[];
}

export interface ManualReviewInput {
  taskId: string;
  desensitizedDigest: string;
  hitCategories: string[];
}

export interface AuditAdapters {
  /** 只触发不等待 auditWorker（wx.cloud.callFunction 互调默认 15s，submit 须 3s 内回执） */
  triggerWorker(taskId: string): Promise<void>;
  /** CloudBase 内置混元语义审核（D-032，不自购外部 API） */
  hunyuanSemanticCheck(input: { text: string; category: string }): Promise<SemanticResult>;
  /** 微信官方文本内容安全识别 msgSecCheck v2（pass/risky/review） */
  msgSecCheckV2(input: { content: string; openid: string; scene?: number; version?: number }): Promise<MsgSecCheckResult>;
  /** 订阅消息触达（D-031 为主，失败静默降级由前端轮询兜底） */
  sendSubscribeMessage(input: SubscribeInput): Promise<void>;
  /** 人工复核入队（D-026/D-017：脱敏登记老板个人腾讯文档台账并 @老板） */
  enqueueManualReview(input: ManualReviewInput): Promise<void>;
}

const HUNYUAN_SYSTEM_PROMPT = [
  '你是《人生一次》微信小程序的社区内容安全审核助手。',
  '只判断用户文本是否违法违规、有违人伦或明显不适宜公开，不输出、不复述、不引用用户原文中的任何片段。',
  '严格只输出一行 JSON，不要解释：{"verdict":"pass|risky|review","category":"illegal|ethics|risky|"}',
  '判定口径：明确违规用 risky；无法确认、边界模糊或需人工裁决用 review；正常表达用 pass。'
].join('');

function parseSemanticVerdict(raw: unknown): SemanticResult {
  const text = typeof raw === 'string' ? raw : (raw && typeof (raw as any).text === 'string' ? (raw as any).text : '');
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('AUDIT_UNAVAILABLE: 混元返回无法解析');
  let parsed: any;
  try {
    parsed = JSON.parse(match[0]);
  } catch (_err) {
    throw new Error('AUDIT_UNAVAILABLE: 混元返回无法解析');
  }
  const verdict = parsed && parsed.verdict;
  if (verdict !== 'pass' && verdict !== 'risky' && verdict !== 'review') {
    throw new Error('AUDIT_UNAVAILABLE: 混元结论无效');
  }
  const category = parsed.category === 'illegal' || parsed.category === 'ethics' || parsed.category === 'risky'
    ? parsed.category : undefined;
  return {
    verdict,
    category,
    hitCategories: verdict === 'pass' ? [] : [category || 'risky']
  };
}

function statusPhrase(status: AuditStatus): string {
  switch (status) {
    case 'APPROVED': return '已通过';
    case 'REJECTED': return '未通过';
    case 'TIMEOUT': return '请重试';
    default: return '审核中';
  }
}

/** 云端真实实现：按 CloudBase / wx-server-sdk 常规形式封装，云端联调确认具体 API */
export const cloudAdapters: AuditAdapters = {
  triggerWorker(taskId: string): Promise<void> {
    // 云端联调确认具体 API：cloud.callFunction({ name, data })，只触发不等待结果
    try {
      const cloud = getSdk();
      void Promise.resolve(cloud.callFunction({
        name: 'auditWorker',
        data: { action: 'run', taskId }
      })).catch(() => undefined);
    } catch (_err) {
      // 触发失败由 auditSweeper 定时兜底，不阻断 submit 回执
    }
    return Promise.resolve();
  },

  async hunyuanSemanticCheck(input: { text: string; category: string }): Promise<SemanticResult> {
    // 云端联调确认具体 API：cloud.ai().createModel('cloudbase').generateText({ model: 'hunyuan', messages })
    const cloud = getSdk();
    if (typeof cloud.ai !== 'function') {
      throw new Error('AUDIT_UNAVAILABLE: 当前环境未开通 CloudBase 内置混元');
    }
    const ai = cloud.ai();
    const model = ai.createModel('cloudbase');
    const res = await model.generateText({
      model: 'hunyuan',
      messages: [
        { role: 'system', content: HUNYUAN_SYSTEM_PROMPT },
        { role: 'user', content: `分类=${input.category}\n内容=${input.text}` }
      ]
    }, { timeout: 20000 });
    return parseSemanticVerdict(res);
  },

  async msgSecCheckV2(input: { content: string; openid: string; scene?: number; version?: number }): Promise<MsgSecCheckResult> {
    // 云端联调确认具体 API：cloud.openapi.security.msgSecCheck({ content, openid, scene, version })
    const cloud = getSdk();
    const res = await cloud.openapi.security.msgSecCheck({
      content: input.content,
      openid: input.openid,
      scene: input.scene ?? 2,
      version: input.version ?? 2
    });
    const result = res && res.result ? res.result : res;
    const suggest = result && result.suggest;
    if (suggest !== 'pass' && suggest !== 'risky' && suggest !== 'review') {
      throw new Error('AUDIT_UNAVAILABLE: msgSecCheck 返回无效');
    }
    const detail = Array.isArray(result?.detail) ? result.detail : [];
    const hitCategories: string[] = [];
    for (const item of detail) {
      const code = MSG_SEC_LABEL_MAP[Number(item?.label)];
      if (code && hitCategories.indexOf(code) < 0) hitCategories.push(code);
    }
    if (suggest !== 'pass' && hitCategories.length === 0) hitCategories.push('risky');
    return { suggest, hitCategories };
  },

  async sendSubscribeMessage(input: SubscribeInput): Promise<void> {
    // 云端联调确认具体 API：cloud.openapi.subscribeMessage.send + 订阅模板 ID 与字段映射
    if (!input.templateId) return;
    const cloud = getSdk();
    await cloud.openapi.subscribeMessage.send({
      touser: input.openid,
      templateId: input.templateId,
      page: 'pages/publish/publish',
      data: {
        thing1: { value: '审核结果通知' },
        phrase3: { value: statusPhrase(input.status) }
      },
      lang: 'zh_CN',
      miniprogramState: 'developer'
    });
  },

  async enqueueManualReview(_input: ManualReviewInput): Promise<void> {
    // 云端联调确认具体 API：老板个人腾讯文档《人生一次》人工复核台账写入方式（无 API 凭据，禁止编造）
    // 脱敏摘要与入队结构已由 auditWorker 事务写入 auditTasks.manualReview 与 auditLogs，
    // 此处仅预留台账写入调用点，不访问外部文档、不打印日志。
    return Promise.resolve();
  }
};

export interface MockAdapterResponses {
  semantic?: SemanticResult;
  msgSecCheck?: MsgSecCheckResult;
  semanticDelayMs?: number;
  msgSecCheckDelayMs?: number;
  subscribeShouldFail?: boolean;
  manualReviewShouldFail?: boolean;
}

export interface MockAdapterCalls {
  triggerWorker: string[];
  hunyuanSemanticCheck: Array<{ text: string; category: string }>;
  msgSecCheckV2: Array<{ content: string; openid: string; scene?: number; version?: number }>;
  sendSubscribeMessage: SubscribeInput[];
  enqueueManualReview: ManualReviewInput[];
}

/** 本地模拟实现：供无 CloudBase 环境绑定时的状态机完整冒烟验证 */
export function createMockAdapters(responses: MockAdapterResponses = {}): {
  adapters: AuditAdapters;
  calls: MockAdapterCalls;
  setResponses(next: MockAdapterResponses): void;
} {
  const calls: MockAdapterCalls = {
    triggerWorker: [],
    hunyuanSemanticCheck: [],
    msgSecCheckV2: [],
    sendSubscribeMessage: [],
    enqueueManualReview: []
  };
  let current = { ...responses };
  const wait = (ms: number) => ms > 0 ? new Promise<void>(resolve => setTimeout(resolve, ms)) : Promise.resolve();

  const adapters: AuditAdapters = {
    async triggerWorker(taskId: string): Promise<void> {
      calls.triggerWorker.push(taskId);
    },
    async hunyuanSemanticCheck(input: { text: string; category: string }): Promise<SemanticResult> {
      calls.hunyuanSemanticCheck.push({ text: input.text, category: input.category });
      await wait(current.semanticDelayMs ?? 0);
      return current.semantic ?? { verdict: 'pass', hitCategories: [] };
    },
    async msgSecCheckV2(input: { content: string; openid: string; scene?: number; version?: number }): Promise<MsgSecCheckResult> {
      calls.msgSecCheckV2.push({ ...input });
      await wait(current.msgSecCheckDelayMs ?? 0);
      return current.msgSecCheck ?? { suggest: 'pass', hitCategories: [] };
    },
    async sendSubscribeMessage(input: SubscribeInput): Promise<void> {
      calls.sendSubscribeMessage.push(input);
      if (current.subscribeShouldFail) throw new Error('订阅消息发送失败（模拟）');
    },
    async enqueueManualReview(input: ManualReviewInput): Promise<void> {
      calls.enqueueManualReview.push(input);
      if (current.manualReviewShouldFail) throw new Error('台账写入失败（模拟）');
    }
  };
  return {
    adapters,
    calls,
    setResponses(next: MockAdapterResponses) { current = { ...next }; }
  };
}

let injected: AuditAdapters | null = null;

export function setAdapters(adapters: AuditAdapters | null): void {
  injected = adapters;
}

export function getAdapters(): AuditAdapters {
  return injected || cloudAdapters;
}

/** 读取云端订阅模板 ID（由 configs 提供；缺失时订阅消息静默跳过，轮询兜底） */
export function resolveSubscribeTemplateId(configs: RuntimeConfigs): string {
  return configs.subscribeTemplateId || configs.auditNoticeTemplateId || '';
}

/** 订阅消息发送失败静默降级，不重复扣减额度、不打印用户标识与原文 */
export async function notifyAuditResultSafely(
  configs: RuntimeConfigs,
  input: { openid: string; taskId: string; status: AuditStatus; categoryLabels?: string[] }
): Promise<void> {
  try {
    const templateId = resolveSubscribeTemplateId(configs);
    if (!templateId) return;
    await getAdapters().sendSubscribeMessage({
      openid: input.openid,
      templateId,
      status: input.status,
      categoryLabels: input.categoryLabels
    });
  } catch (_err) {
    // 静默降级，轮询兜底
  }
}
